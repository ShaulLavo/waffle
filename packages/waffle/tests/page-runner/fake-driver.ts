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
function blankObservation(doc = ""): Observation {
  return { doc, ackedThrough: -1, failure: null, pending: 0, retired: false, controlFailure: null };
}
/**
 * One document the fake driver shows: its observation, its requests in flight and its retirement
 * poll. Leaving it, when navigation begins or the driver stops, aborts those requests and starts
 * nothing more for it, as a real page's script dies with its document.
 */
class FakePage {
  readonly requests = new AbortController();
  retirement: ReturnType<typeof setInterval> | undefined;
  constructor(public observation: Observation) {}
  get left(): boolean {
    return this.requests.signal.aborted;
  }
  leave(): void {
    clearInterval(this.retirement);
    this.requests.abort(new DOMException("Fake page left", "AbortError"));
  }
}
/** Deterministic host/lifecycle control. Never used to claim browser suite coverage. */
export class FakeDriver implements Driver {
  stopCalls = 0;
  navigations = 0;
  origin = "";
  currentURL = "";
  currentDoc = "";
  closed = false;
  private page = new FakePage(blankObservation());
  private halted = false;
  private lost = false;
  private uncertaintySource: { readonly uncertain: boolean } | undefined;
  /** Runs before each report is sent, in the order the page sends them. */
  beforeSend: ((body: Body) => void) | undefined;
  protected configuration: Record<string, unknown> = {};
  constructor(
    readonly mode: FakeMode,
    readonly command?: FakeCommand,
  ) {}
  get uncertain(): boolean {
    return this.uncertaintySource ? this.uncertaintySource.uncertain : this.lost;
  }
  set uncertain(value: boolean) {
    this.lost = value;
  }
  /** Reports another driver's uncertainty as this driver's own from now on. */
  followUncertainty(source: { readonly uncertain: boolean }): void {
    this.uncertaintySource = source;
  }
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
  /** Ends the fake in real time: the current page is left and no navigation starts again. */
  halt(): void {
    this.halted = true;
    this.page.leave();
  }
  async navigate(url: string, signal?: AbortSignal): Promise<void> {
    this.page.leave();
    if (this.halted) throw new DOMException("Fake driver halted", "AbortError");
    const page = new FakePage(blankObservation());
    this.page = page;
    this.navigations++;
    this.currentURL = url;
    this.origin = new URL(url).origin;
    const requests = signal
      ? AbortSignal.any([page.requests.signal, signal])
      : page.requests.signal;
    const html = await (await fetch(url, { signal: requests })).text();
    const encoded = /window\.__suiteConfiguration=(.+?)<\/script>/.exec(html)?.[1];
    const config: unknown = JSON.parse(encoded ?? "null");
    if (!record(config)) throw new Error("Missing fake page configuration");
    this.configuration = config;
    this.currentDoc = crypto.randomUUID();
    page.observation = blankObservation(this.currentDoc);
    await this.send({ kind: "hello", token: String(config.token), group: String(config.group) });
    await this.run(config.role, config.request);
  }
  protected async run(role: unknown, request: unknown): Promise<void> {
    if (role === "finish") {
      if (this.mode === "finish-error")
        await this.send({ kind: "error", message: "finish failed without active case" });
      await this.send({ kind: "run-complete", remaining: [] });
      if (this.mode === "final-ack-loss") {
        this.page.observation.failure = "Final acknowledgement lost";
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
    const page = this.page;
    await this.send({ kind: "doc-complete" });
    if (page.left) return;
    let busy = false;
    page.retirement = setInterval(() => {
      if (busy) return;
      busy = true;
      void this.pollRetirement(page).finally(() => {
        busy = false;
      });
    }, 1);
  }
  /** Polls `page`'s retirement; a left page's poll is aborted and reports nothing. */
  private async pollRetirement(page: FakePage): Promise<void> {
    if (this.mode === "unretired" && this.configuration.role === "case") return;
    try {
      const url = `${this.origin}/retire?run=${String(this.configuration.run)}&doc=${page.observation.doc}`;
      const response = await fetch(url, { signal: page.requests.signal });
      const command: unknown = await response.json();
      if (!response.ok || !hostReply(command)) throw new Error("Invalid retirement reply");
      if (page.left) return;
      if (command.kind === "cancelled") return clearInterval(page.retirement);
      if (!command.retire) return;
      clearInterval(page.retirement);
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
    this.beforeSend?.(body);
    // The report belongs to the page that sent it: leaving that page aborts it.
    const { observation, requests } = this.page;
    const response = await fetch(`${this.origin}/report`, {
      method: "POST",
      body: JSON.stringify({
        run: this.configuration.run,
        doc: observation.doc,
        seq: observation.ackedThrough + 1,
        ...body,
      }),
      signal: requests.signal,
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
      return { ...this.page.observation, doc: this.currentDoc };
    return new Function("window", source)({ __pageRunner: this.page.observation });
  }
  stop(): Promise<DriverCleanup> {
    this.stopCalls++;
    this.page.leave();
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
