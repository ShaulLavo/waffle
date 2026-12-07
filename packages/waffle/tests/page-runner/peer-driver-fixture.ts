import { record, type Body } from "../../testing/page-runner/protocol.js";
import { OrderedReporter } from "../../testing/page-runner/ordered-reporter.js";
import { FakeDriver } from "./fake-driver.js";

export type PeerFault =
  | "none"
  | "close-present"
  | "close-wrong"
  | "reload-old"
  | "reload-handle"
  | "create-existing"
  | "create-hang";
class PeerDocument {
  readonly reporter: OrderedReporter<Body>;
  readonly window: Record<string, unknown>;
  private retiring: ReturnType<typeof setInterval> | undefined;
  private polling: Promise<void> | undefined;
  private terminalWork: Promise<void> | undefined;
  private stopped = false;
  readonly host = {
    phase: "admitting",
    transition: null as { id: string; acknowledgedThrough: number | null } | null,
    prepareTransition: (id: string) => {
      if (this.host.transition) throw new Error("Duplicate transition");
      const transition = { id, acknowledgedThrough: null as number | null };
      this.host.transition = transition;
      void this.reporter
        .send({ kind: "transition-ready", transitionId: id })
        .then(() => {
          transition.acknowledgedThrough = this.reporter.observation.ackedThrough;
        })
        .catch(() => {});
    },
    task: (operation: string, source: string) => {
      const task: Promise<unknown> = new Function("window", `return (async () => {${source}\n})()`)(
        this.window,
      );
      void task
        .then(() =>
          this.reporter.send({ kind: "task-end", caseId: "peer", operation, status: "pass" }),
        )
        .catch(() => {});
    },
    verdict: (body: { status: "pass" | "fail"; result?: unknown; error?: string }) => {
      if (this.stopped) return;
      this.host.phase = "teardown";
      this.terminalWork = this.terminal(body).catch(() => {});
    },
  };
  constructor(
    readonly config: Record<string, unknown>,
    readonly url: string,
    readonly driver: PeerDriverFixture,
  ) {
    const origin = new URL(url).origin;
    this.reporter = new OrderedReporter(String(config.run), async (path, init) => {
      const response = await fetch(origin + path, init);
      if (
        driver.holdPeerReadyAcknowledgement &&
        String(init.body).includes('"kind":"peer-ready"')
      ) {
        driver.peerReadyReceived.resolve();
        await driver.peerReadyRelease.promise;
      }
      if (String(init.body).includes('"kind":"transition-ready"')) {
        driver.prepared.resolve();
        if (driver.holdAcknowledgement) await driver.release.promise;
      }
      return response;
    });
    this.window = {
      __suiteConfiguration: config,
      __pageRunner: this.reporter.observation,
      __hostCase: this.host,
      effects: driver.effects,
    };
  }
  async start(): Promise<void> {
    if (this.stopped) return;
    await this.reporter.send({
      kind: "hello",
      token: String(this.config.token),
      group: String(this.config.group),
    });
    if (this.stopped) return;
    this.reporter.startHeartbeat(5);
    if (this.config.role === "peer") {
      await this.reporter.send({ kind: "peer-ready" });
      if (this.stopped) return;
      this.host.phase = "driving";
      return;
    }
    if (this.config.role === "case") {
      await this.reporter.send({ kind: "case-ready", caseId: "peer" });
      if (this.stopped) return;
      this.host.phase = "ready";
      return;
    }
    await this.reporter.send(
      this.config.role === "list"
        ? { kind: "list", cases: ["peer"] }
        : { kind: "run-complete", remaining: [] },
    );
    if (this.stopped) return;
    await this.complete();
  }
  private async terminal(body: {
    status: "pass" | "fail";
    result?: unknown;
    error?: string;
  }): Promise<void> {
    if (this.stopped) return;
    await this.reporter.send({ kind: "case-teardown", caseId: "peer" });
    if (this.stopped) return;
    await this.reporter.send({
      kind: "case-end",
      caseId: "peer",
      ...body,
      result: { body, teardown: { status: "pass" } },
    });
    if (this.stopped) return;
    this.host.phase = "terminal";
    await this.complete();
  }
  private async complete(): Promise<void> {
    if (this.stopped) return;
    await this.reporter.send({ kind: "doc-complete" });
    if (this.stopped) return;
    this.retiring = setInterval(() => this.poll(), 1);
  }
  private poll(): void {
    if (this.stopped || this.polling) return;
    this.polling = this.pollRetirement();
    void this.polling.then(
      () => {
        this.polling = undefined;
      },
      () => {
        // Keep the rejected promise owned so stop() reports the transport failure.
        clearInterval(this.retiring);
        this.retiring = undefined;
      },
    );
  }
  private async pollRetirement(): Promise<void> {
    const command = await this.reporter.control(
      `/retire?run=${String(this.config.run)}&doc=${this.reporter.observation.doc}`,
    );
    if (command.kind === "cancelled") {
      clearInterval(this.retiring);
      this.retiring = undefined;
      return;
    }
    if (!command.retire) return;
    clearInterval(this.retiring);
    this.retiring = undefined;
    await this.reporter.send({ kind: "retire-ready" });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.retiring);
    this.retiring = undefined;
    const settled = await Promise.allSettled([
      this.terminalWork,
      this.polling,
      this.reporter.stop(),
    ]);
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}
export class PeerDriverFixture extends FakeDriver {
  readonly windows = new Map<string, PeerDocument | null>([["root", null]]);
  readonly effects: number[] = [];
  readonly actions: string[] = [];
  prepared = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  holdAcknowledgement = false;
  holdPeerReadyAcknowledgement = false;
  readonly peerReadyReceived = Promise.withResolvers<void>();
  readonly peerReadyRelease = Promise.withResolvers<void>();
  readonly peerAdmissionObserved = Promise.withResolvers<{ phase: string; pending: number }>();
  private readonly peerStarts: Promise<void>[] = [];
  selectionGate: Promise<void> | undefined;
  selected = "root";
  constructor(readonly fault: PeerFault = "none") {
    super("pass");
  }
  override async createWindow(): Promise<string> {
    this.actions.push("create");
    if (this.fault === "create-existing") return "root";
    if (this.fault === "create-hang") {
      this.uncertain = true;
      await this.release.promise;
    }
    const handle = crypto.randomUUID();
    this.windows.set(handle, null);
    return handle;
  }
  override async selectWindow(handle: string): Promise<void> {
    if (this.selectionGate) await this.selectionGate;
    if (!this.windows.has(handle)) throw new Error("Exact peer missing");
    this.selected = handle;
  }
  override async handle(): Promise<string> {
    return this.selected;
  }
  override async handles(): Promise<string[]> {
    return Array.from(this.windows.keys());
  }
  override async url(): Promise<string> {
    return this.document().url;
  }
  private document(): PeerDocument {
    const value = this.windows.get(this.selected);
    if (!value) throw new Error("No fake document");
    return value;
  }
  override async navigate(url: string): Promise<void> {
    this.navigations++;
    await this.windows.get(this.selected)?.stop();
    const html = await (await fetch(url)).text();
    const value: unknown = JSON.parse(
      /window\.__suiteConfiguration=(.+?)<\/script>/.exec(html)?.[1] ?? "null",
    );
    if (!record(value)) throw new Error("No fake configuration");
    const page = new PeerDocument(value, url, this);
    this.windows.set(this.selected, page);
    const started = page.start();
    if (value.role === "peer" && this.holdPeerReadyAcknowledgement) {
      this.peerStarts.push(
        started.catch((error: unknown) => {
          if (!page.reporter.signal.aborted) throw error;
        }),
      );
      void started.catch(() => {});
      await this.peerReadyReceived.promise;
      return;
    }
    await started;
  }
  override async reloadWindow(): Promise<void> {
    this.actions.push("reload");
    if (this.fault === "reload-old") return;
    await this.navigate(this.document().url);
    if (this.fault === "reload-handle") this.selected = "root";
  }
  override async closeWindow(): Promise<void> {
    this.actions.push("close");
    if (this.fault === "close-present") return;
    const handle = this.fault === "close-wrong" ? "root" : this.selected;
    await this.windows.get(handle)?.stop();
    this.windows.delete(handle);
  }
  override async script(source: string): Promise<unknown> {
    const page = this.document();
    const value: unknown = new Function("window", "location", source)(page.window, {
      href: page.url,
    });
    if (source.includes("return h.phase === 'driving' && window.__pageRunner.pending === 0;"))
      this.peerAdmissionObserved.resolve({
        phase: page.host.phase,
        pending: page.reporter.observation.pending,
      });
    return value;
  }
  override async stop() {
    const stopping = Array.from(this.windows.values(), async (page) => page?.stop());
    this.peerReadyRelease.resolve();
    const settled = await Promise.allSettled(stopping.concat(this.peerStarts));
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
    return super.stop();
  }
}
