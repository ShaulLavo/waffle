import { observePlaywrightPage } from "./playwright-observer.js";
import { settleBootstrapNavigation } from "./bootstrap-navigation.js";
import { record, type HostKey } from "./protocol.js";
import { driverResponseLimit } from "./safari-driver.js";
import { navigateTestPage } from "../browser-navigation.js";
import { dirname } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { BrowserRunnerLifecycle, type engines } from "../browser-runner-lifecycle.js";
import { SerializableAggregateError, serializeError } from "../error-serialization.js";
import {
  bounded,
  DeadlineError,
  WebDriverError,
  type Driver,
  type DriverCleanup,
  type DriverPressControl,
  type DriverObservationBinding,
  type DriverObservation,
  type ObservationOwner,
} from "./driver.js";
/** Reply bound for a script without an owning operation deadline, such as a liveness probe. */
export const scriptProbeLimitMs = 3000;
/** Bound on closing a supplied page when the driver stops. */
const suppliedPageCloseMs = 10_000;
/**
 * State a test hands the driver in place of what `start` and `observe` would create. Internal:
 * the published `PlaywrightDriver` constructor takes none of it.
 */
export type LocalBrowserParts = {
  /**
   * An open page the driver owns as its root window. The driver counts as started: `start` refuses,
   * and `stop` closes this page instead of a browser it launched.
   */
  readonly page?: Page;
  /** Observations this driver owns from the start and retires when it stops. */
  readonly observations?: ReadonlyMap<string, ObservationOwner>;
};
/**
 * The Playwright driver's implementation. `PlaywrightDriver` publishes it without the test parts.
 * Local runner regressions only. Not an iOS adapter or a replacement storage body.
 */
export class LocalBrowserDriver implements Driver {
  private readonly lifecycle = new BrowserRunnerLifecycle(600_000, undefined, undefined, "caller");
  private readonly suppliedPage: Page | undefined;
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private readonly pages = new Map<string, Page>();
  private readonly evaluations = new Set<Promise<unknown>>();
  private stopping: Promise<DriverCleanup> | undefined;
  protected readonly contextPersistence: "persistent" | "ephemeral" = "persistent";
  uncertain = false;
  constructor(
    private readonly engine: keyof typeof engines,
    private readonly scratch: string,
    private readonly launchArgs?: readonly string[],
    parts: LocalBrowserParts = {},
  ) {
    this.observations = new Map(parts.observations);
    this.suppliedPage = parts.page;
    if (!parts.page) return;
    this.page = parts.page;
    this.pages.set("root", parts.page);
  }
  async start(signal: AbortSignal): Promise<void> {
    if (this.suppliedPage) throw new Error("The driver already owns a supplied page");
    signal.throwIfAborted();
    // The host already added its own scratch directory below the supervised root.
    // Give the browser a sibling, not another nested layer in its socket-path budget.
    await this.lifecycle.init(dirname(this.scratch));
    this.context = await this.createContext();
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    this.pages.set("root", this.page);
    this.page.on("console", (message) => {
      if (message.type() === "error") console.error("Local runner console", message.text());
    });
    this.page.on("pageerror", (error) => console.error("Local runner page error", error));
    this.page.on("requestfailed", (request) =>
      console.error("Local runner request failed", request.url(), request.failure()),
    );
  }
  private async createContext(): Promise<BrowserContext> {
    if (this.contextPersistence === "ephemeral") {
      const browser = await this.lifecycle.launch(this.engine);
      return browser.newContext();
    }
    const profile = await this.lifecycle.directory(this.lifecycle.scratch, "p-");
    return this.launchArgs === undefined
      ? this.lifecycle.persistent(this.engine, profile)
      : this.lifecycle.persistent(this.engine, profile, this.launchArgs);
  }
  private readonly observedWindows = new Map<string, string>();
  private readonly observations: Map<string, ObservationOwner>;
  async observe(binding: DriverObservationBinding): Promise<DriverObservation> {
    if (this.observations.has(binding.expectedURL) || this.observedWindows.has(binding.window))
      throw new Error("Document generation already observed");
    const page = this.current();
    if (
      (await this.handle(binding.signal)) !== binding.window ||
      page.url() !== binding.bootstrapURL
    )
      throw new Error("Observation is not the exact existing Page");
    const observation = observePlaywrightPage(page, binding);
    this.observations.set(binding.expectedURL, observation);
    this.observedWindows.set(binding.window, binding.expectedURL);
    return this.ownObservation(observation, binding);
  }
  private ownObservation(
    observation: ReturnType<typeof observePlaywrightPage>,
    binding: DriverObservationBinding,
  ): DriverObservation {
    let retirement: Promise<void> | undefined;
    return {
      failure: observation.failure,
      diagnosticSnapshot: () => observation.diagnosticSnapshot(),
      workerOrdinal: (worker) => observation.workerOrdinal(worker),
      ...(binding.console
        ? { console: () => observation.console(), settleConsole: () => observation.settleConsole() }
        : {}),
      navigationComplete: () => observation.navigationComplete(),
      check: () => observation.check(),
      workers: () => observation.workers(),
      onRequest: (callback) => observation.onRequest(callback),
      onWorker: (callback) => observation.onWorker(callback),
      waitForWorkerClose: (worker) => observation.waitForWorkerClose(worker),
      waitForWorkerURLClose: (url) => observation.waitForWorkerURLClose(url),
      beginDocumentClose: (nextURL) => observation.beginDocumentClose(nextURL),
      documentRetirement: () => observation.documentRetirement(),
      revokeActions: () => observation.revokeActions(),
      revoke: () => observation.revoke(),
      stop: () =>
        (retirement ??= observation.stop().then(() => {
          this.observations.delete(binding.expectedURL);
          this.observedWindows.delete(binding.window);
        })),
    };
  }
  protected current(): Page {
    if (!this.page) throw new Error("No page");
    return this.page;
  }
  async createWindow(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (!this.context) throw new Error("No context");
    const page = await this.context.newPage();
    const handle = crypto.randomUUID();
    this.pages.set(handle, page);
    return handle;
  }
  async selectWindow(handle: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const page = this.pages.get(handle);
    if (!page || page.isClosed()) throw new Error("Unknown window handle");
    this.page = page;
  }
  async reloadWindow(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    try {
      await this.current().reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
    } catch (error) {
      this.uncertain = true;
      throw error;
    }
  }
  async closeWindow(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    try {
      await this.current().close();
    } catch (error) {
      this.uncertain = true;
      throw error;
    }
  }
  async navigate(url: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    try {
      await navigateTestPage(this.current(), url, { timeout: 15_000 });
      await settleBootstrapNavigation(this, url, signal);
    } catch (error) {
      this.uncertain = true;
      throw error;
    }
  }
  async handle(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    for (const [handle, page] of this.pages) {
      if (page === this.current() && !page.isClosed()) return handle;
    }
    throw new Error("Current window closed");
  }
  async handles(signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted();
    return Array.from(this.pages)
      .filter(([, page]) => !page.isClosed())
      .map(([handle]) => handle);
  }
  async url(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return this.current().url();
  }
  async script(source: string, signal: AbortSignal, until?: number): Promise<unknown> {
    signal.throwIfAborted();
    try {
      // The page encodes the result as one JSON string, the shape WebDriver returns. Playwright's
      // own result protocol wraps every array element and object field in its own object and
      // decodes them synchronously here, which blocks every suite sharing this event loop for
      // hundreds of milliseconds on a large answer and spends their deadlines.
      const raw: Promise<unknown> = this.current().evaluate(
        async (script) => JSON.stringify({ value: await new Function(script)() }),
        source,
      );
      this.evaluations.add(raw);
      const settled = () => {
        this.evaluations.delete(raw);
      };
      void raw.then(settled, settled);
      const limit =
        until === undefined
          ? scriptProbeLimitMs
          : Math.max(scriptProbeLimitMs, until - performance.now());
      const encoded = await bounded(raw, limit, "script probe");
      if (typeof encoded !== "string") throw new Error("Malformed script answer encoding");
      if (Buffer.byteLength(encoded, "utf8") > driverResponseLimit)
        throw new Error("WebDriver response exceeds 4 MiB UTF-8 limit");
      const answer: unknown = JSON.parse(encoded);
      if (!record(answer)) throw new Error("Malformed script answer envelope");
      return answer.value;
    } catch (error) {
      this.uncertain = true;
      if (error instanceof DeadlineError) throw new WebDriverError("script timeout", error.message);
      throw error;
    }
  }
  async press(key: HostKey, control: DriverPressControl): Promise<void> {
    try {
      await control.dispatch(() => this.current().keyboard.press(key));
    } catch (error) {
      this.uncertain = true;
      throw error;
    }
  }
  stop(signal?: AbortSignal): Promise<DriverCleanup> {
    return (this.stopping ??= this.stopOnce(signal));
  }
  private async stopOnce(signal: AbortSignal | undefined): Promise<DriverCleanup> {
    // An async wrapper turns a synchronous stop failure into a rejection, so every owner stops.
    const results = await Promise.allSettled(
      Array.from(this.observations.values(), async (owner) => owner.stop()),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    try {
      // Evaluations settle once their page or browser closes; drain them only after every close
      // succeeded, so an unconfirmed close is reported instead of waiting on them.
      if (this.suppliedPage)
        await bounded(this.suppliedPage.close(), suppliedPageCloseMs, "supplied page close");
      await this.lifecycle.close(signal);
      await Promise.allSettled(this.evaluations);
    } catch (error) {
      failures.push(error);
    }
    if (!failures.length)
      return {
        session: {
          status: "confirmed",
          detail: this.suppliedPage ? "Supplied page closed" : "Local browser context stopped",
        },
        launcher: { status: "confirmed", detail: "Local browser joined" },
        serviceDisposition: "No native service",
      };
    const error =
      failures.length === 1
        ? failures[0]
        : new SerializableAggregateError(failures, "Local browser cleanup failed");
    const detail = `${JSON.stringify(serializeError(error))}; browser root ${this.lifecycle.scratch}`;
    return {
      session: { status: "unconfirmed", detail },
      launcher: { status: "unconfirmed", detail },
      serviceDisposition: "No native service",
    };
  }
}
