import { hostReply } from "../../testing/page-runner/report-control.js";
import type { StorageEntry } from "../../testing/storage-allocation.js";
import type {
  Driver,
  DriverCleanup,
  DriverPressControl,
} from "../../testing/page-runner/driver.js";
import { record, type Body, type HostKey } from "../../testing/page-runner/protocol.js";
import { listIds } from "../../testing/page-runner/storage-policy.js";
import { storageTests, opfsStorageTests } from "../../testing/storage-browser.js";
import type { Observation } from "../../testing/page-runner/reporter.js";
export type FakeMode =
  | "pass"
  | "unretired"
  | "assertion"
  | "finish-error"
  | "final-ack-loss"
  | "reload"
  | "close"
  | "driver-lost"
  | "hang-delete"
  | "cleanup-fails";
export type FakeCommand = {
  list: unknown;
  result?: unknown;
  allocation?: StorageEntry;
};
/** Deterministic host/lifecycle control. Never used to claim browser suite coverage. */
export class FakeDriver implements Driver {
  uncertain = false;
  stopCalls = 0;
  navigations = 0;
  origin = "";
  currentURL = "";
  currentDoc = "";
  closed = false;
  private observation: Observation = {
    doc: "",
    ackedThrough: -1,
    failure: null,
    pending: 0,
    retired: false,
    controlFailure: null,
  };
  /** Retirement polls, each bound to the document that started it. */
  private readonly retirements = new Set<ReturnType<typeof setInterval>>();
  protected configuration: Record<string, unknown> = {};
  constructor(
    readonly mode: FakeMode,
    readonly command?: FakeCommand,
  ) {}
  async press(_key: HostKey, control: DriverPressControl): Promise<void> {
    await control.dispatch(async () => {});
  }
  async start(): Promise<void> {}
  async createWindow(): Promise<string> {
    throw new Error("Unexpected fake peer creation");
  }
  async selectWindow(handle: string): Promise<void> {
    if (handle !== "root") throw new Error("Unknown fake window");
  }
  async reloadWindow(): Promise<void> {
    throw new Error("Unexpected fake refresh");
  }
  async closeWindow(): Promise<void> {
    throw new Error("Unexpected fake close");
  }
  async navigate(url: string): Promise<void> {
    this.stopRetirements();
    this.navigations++;
    this.currentURL = url;
    this.origin = new URL(url).origin;
    const html = await (await fetch(url)).text();
    const encoded = /window\.__suiteConfiguration=(.+?)<\/script>/.exec(html)?.[1];
    const config: unknown = JSON.parse(encoded ?? "null");
    if (!record(config)) throw new Error("Missing fake page configuration");
    this.configuration = config;
    this.currentDoc = crypto.randomUUID();
    this.observation = {
      doc: this.currentDoc,
      ackedThrough: -1,
      failure: null,
      pending: 0,
      retired: false,
      controlFailure: null,
    };
    await this.send({ kind: "hello", token: String(config.token), group: String(config.group) });
    await this.run(config.role, config.request);
  }
  protected async run(role: unknown, request: unknown): Promise<void> {
    if (role === "finish") {
      if (this.mode === "finish-error")
        await this.send({ kind: "error", message: "finish failed without active case" });
      await this.send({ kind: "run-complete", remaining: [] });
      if (this.mode === "final-ack-loss") {
        this.observation.failure = "Final acknowledgement lost";
        return;
      }
    } else if (role === "list") {
      const cases = {
        indexeddb: storageTests("/fs-worker.js").map((item) => item.label),
        opfs: opfsStorageTests("/fs-worker.js").map((item) => item.label),
      };
      if (!this.command) listIds(cases);
      await this.send({ kind: "list", cases: this.command ? this.command.list : cases });
    } else if (record(request)) await this.case(request);
    await this.completeDocument();
  }
  protected async completeDocument(): Promise<void> {
    const observation = this.observation;
    await this.send({ kind: "doc-complete" });
    // A page the host navigated away from while its report was in flight starts nothing more.
    if (this.observation !== observation) return;
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void this.pollRetirement(observation, () => this.endRetirement(timer)).finally(() => {
        busy = false;
      });
    }, 1);
    this.retirements.add(timer);
  }
  private endRetirement(timer: ReturnType<typeof setInterval>): void {
    clearInterval(timer);
    this.retirements.delete(timer);
  }
  private stopRetirements(): void {
    for (const timer of this.retirements) clearInterval(timer);
    this.retirements.clear();
  }
  /** Polls the retirement of `observation`'s document and never reports into a newer one. */
  private async pollRetirement(observation: Observation, end: () => void): Promise<void> {
    if (this.mode === "unretired" && this.configuration.role === "case") return;
    try {
      const url = `${this.origin}/retire?run=${String(this.configuration.run)}&doc=${observation.doc}`;
      const response = await fetch(url);
      const command: unknown = await response.json();
      if (!response.ok || !hostReply(command)) throw new Error("Invalid retirement reply");
      if (this.observation !== observation || command.kind === "cancelled") return end();
      if (!command.retire) return;
      end();
      await this.send({ kind: "retire-ready" });
    } catch {}
  }
  private async case(_request: Record<string, unknown>): Promise<void> {
    const caseId = String(this.configuration.caseId);
    await this.send({ kind: "case-start", caseId });
    if (this.command?.allocation)
      await this.send({ kind: "allocation", entry: this.command.allocation });
    const result = this.command && "result" in this.command ? { result: this.command.result } : {};
    await this.send(
      this.mode === "assertion"
        ? { kind: "case-end", caseId, status: "fail", error: "Original assertion" }
        : { kind: "case-end", caseId, status: "pass", ...result },
    );
    if (this.mode === "reload") this.currentDoc = "replacement-document";
    if (this.mode === "close") this.closed = true;
    if (this.mode === "driver-lost") this.uncertain = true;
  }
  protected async send(body: Body): Promise<void> {
    // Acknowledge on the document that sent the report, even if a navigation replaced it since.
    const observation = this.observation;
    const response = await fetch(`${this.origin}/report`, {
      method: "POST",
      body: JSON.stringify({
        run: this.configuration.run,
        doc: observation.doc,
        seq: observation.ackedThrough + 1,
        ...body,
      }),
    });
    if (!response.ok) throw new Error(`Fake reporter rejected ${response.status}`);
    observation.ackedThrough++;
  }
  async handle(): Promise<string> {
    if (this.uncertain) throw new Error("driver-lost");
    return "root";
  }
  async handles(): Promise<string[]> {
    if (this.uncertain) throw new Error("driver-lost");
    return this.closed ? [] : ["root"];
  }
  async url(): Promise<string> {
    return this.currentURL;
  }
  async script(source: string): Promise<unknown> {
    if (this.uncertain) throw new Error("driver-lost");
    // The fixture's fake document can be changed independently of report identity.
    if (source === "return window.__pageRunner || null")
      return { ...this.observation, doc: this.currentDoc };
    return new Function("window", source)({ __pageRunner: this.observation });
  }
  stop(): Promise<DriverCleanup> {
    this.stopCalls++;
    this.stopRetirements();
    if (this.mode === "hang-delete") return new Promise(() => {});
    return Promise.resolve({
      session: {
        status: this.mode === "cleanup-fails" ? "unconfirmed" : "confirmed",
        detail: "Fake exact session deletion",
      },
      launcher: { status: "confirmed", detail: "Direct launcher exited" },
      serviceDisposition:
        "Pre-existing launchd HTTPService remains live, never signalled or claimed cleaned",
    });
  }
}
