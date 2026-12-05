import { freemem, totalmem } from "node:os";
import { stripVTControlCharacters } from "node:util";
import {
  navigateTestPage,
  type NavigationPage as TestNavigationPage,
} from "./browser-navigation.js";
import { browserNavigationTimeoutMs } from "./browser-timeouts.js";
import type {
  Browser,
  BrowserContext,
  Frame,
  Page,
  Request as PlaywrightRequest,
  Response as PlaywrightResponse,
} from "playwright";

export type NavigationServerEvent =
  | { kind: "request"; method: string; path: string }
  | { kind: "response-constructed"; path: string; status: number }
  | { kind: "request-aborted"; path: string }
  | { kind: "server-error"; name: string };

/** The newest browser log bytes a case keeps: a crash report or backtrace fits, a chatty run does not. */
const browserLogLimit = 64 * 1024;

/** A kept browser log line's bytes, with the newline that joins it into the report. */
function storedBytes(line: string): number {
  return Buffer.byteLength(line) + 1;
}

/** `text`, or its last `limit` UTF-8 bytes, marked as cut, when it is longer. */
function newestBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  if (bytes.byteLength <= limit) return text;
  const marker = "[cut] ";
  let start = bytes.byteLength - (limit - marker.length);
  // Start on a character: skip UTF-8 continuation bytes (0b10xxxxxx).
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return marker + bytes.subarray(start).toString();
}

export class NavigationDiagnostics {
  private events: string[] = [];
  private capacity = 96;
  private dropped = 0;
  private started = Date.now();
  private browserLines: string[] = [];
  private browserBytes = 0;
  private browserDropped = 0;

  /**
   * Keep a browser log line, such as the browser's native stderr or its exit report, verbatim
   * apart from color codes. Only the newest `browserLogLimit` bytes stay, counted as stored with
   * their newline; a single longer line keeps its last bytes.
   */
  browserLog(line: string): void {
    const clean = stripVTControlCharacters(line).trimEnd();
    const stored = newestBytes(`+${Date.now() - this.started}ms ${clean}`, browserLogLimit - 1);
    this.browserLines.push(stored);
    this.browserBytes += storedBytes(stored);
    while (this.browserBytes > browserLogLimit) {
      this.browserBytes -= storedBytes(this.browserLines.shift()!);
      this.browserDropped++;
    }
  }

  record(event: string): void {
    const clean = event.replace(/[\r\n]+/g, " ").slice(0, 240);
    if (this.events.length === this.capacity) {
      this.events.shift();
      this.dropped++;
    }
    this.events.push(`+${Date.now() - this.started}ms ${clean}`);
  }

  report(caseName: string): string {
    const lines = [`Navigation diagnostics for ${caseName}`].concat(
      this.events,
      this.dropped ? [`${this.dropped} earlier event(s) dropped`] : [],
      [
        "response-constructed is local only; wire delivery and native cancellation reason remain unknown",
      ],
      this.browserReport(),
    );
    return lines.join("\n");
  }

  private browserReport(): string[] {
    if (!this.browserLines.length) return [];
    const dropped = this.browserDropped
      ? [`${this.browserDropped} earlier browser log line(s) dropped`]
      : [];
    return [`Browser log (pw:browser) for this case:`].concat(dropped, this.browserLines);
  }
}

function mebibytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

export function formatNavigationServerEvent(event: NavigationServerEvent): string {
  switch (event.kind) {
    case "request":
      return `server request ${event.method} ${event.path}`;
    case "response-constructed":
      return `server response-constructed ${event.status} ${event.path}`;
    case "request-aborted":
      return `server request-aborted ${event.path}`;
    case "server-error":
      return `server error ${event.name}`;
  }
}

export function storageNavigationResponse(
  request: Request,
  routes: Record<string, Blob | string>,
  observe: (event: NavigationServerEvent) => void,
): Response {
  const path = new URL(request.url).pathname;
  const body = routes[path];
  emitNavigationEvent(observe, { kind: "request", method: request.method, path });
  const aborted = () => emitNavigationEvent(observe, { kind: "request-aborted", path });
  if (request.signal.aborted) aborted();
  else request.signal.addEventListener("abort", aborted, { once: true });
  let contentType: string;
  if (typeof body !== "string" && body !== undefined && body.type) contentType = body.type;
  else contentType = path.endsWith(".js") ? "text/javascript" : "text/html";
  const response = new Response(body ?? "Not found", {
    status: body === undefined ? 404 : 200,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "cache-control": "no-store",
      "content-type": contentType,
    },
  });
  emitNavigationEvent(observe, { kind: "response-constructed", path, status: response.status });
  return response;
}

function emitNavigationEvent(
  observe: (event: NavigationServerEvent) => void,
  event: NavigationServerEvent,
): void {
  try {
    observe(event);
  } catch {}
}

const errorCategories = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
]);

function navigationErrorCategory(error: unknown): string {
  if (!(error instanceof Error)) return "NonError";
  try {
    const category = error.name;
    return errorCategories.has(category) ? category : "Error";
  } catch {
    return "Error";
  }
}

function requestFailureCategory(request: PlaywrightRequest): string {
  switch (request.failure()?.errorText) {
    case "Load request cancelled":
      return "cancelled";
    case "net::ERR_ABORTED":
    case "NS_BINDING_ABORTED":
      return "aborted";
    case undefined:
      return "unknown";
    default:
      return "failed";
  }
}

export function navigationServerError(error: unknown): NavigationServerEvent {
  return { kind: "server-error", name: navigationErrorCategory(error) };
}

type PageEvents = Pick<Page, "on" | "off" | "mainFrame">;
type NavigationPage = PageEvents & TestNavigationPage;
type ContextEvents = Pick<BrowserContext, "on" | "off">;
type BrowserEvents = Pick<Browser, "on" | "off">;

function observeNavigation(
  diagnostics: NavigationDiagnostics,
  page: PageEvents,
  context: ContextEvents,
  browser: BrowserEvents,
): () => void {
  const requested = (request: PlaywrightRequest) =>
    diagnostics.record(`page request ${request.method()} ${new URL(request.url()).pathname}`);
  const responded = (response: PlaywrightResponse) =>
    diagnostics.record(`page response ${response.status()} ${new URL(response.url()).pathname}`);
  const failed = (request: PlaywrightRequest) =>
    diagnostics.record(
      `page requestfailed ${new URL(request.url()).pathname} ${requestFailureCategory(request)}`,
    );
  const finished = (request: PlaywrightRequest) =>
    diagnostics.record(`page requestfinished ${new URL(request.url()).pathname}`);
  const navigated = (frame: Frame) => {
    if (frame === page.mainFrame())
      diagnostics.record(`page framenavigated ${new URL(frame.url()).pathname}`);
  };
  const loaded = () => diagnostics.record("page load");
  const dom = () => diagnostics.record("page domcontentloaded");
  // An out-of-memory kill leaves no browser output, so note how much memory the host had left.
  const crashed = () =>
    diagnostics.record(
      `page crash (host free memory ${mebibytes(freemem())} of ${mebibytes(totalmem())} MiB)`,
    );
  const pageClosed = () => diagnostics.record("page close");
  const errored = (error: Error) =>
    diagnostics.record(`page pageerror ${navigationErrorCategory(error)}`);
  const contextClosed = () => diagnostics.record("context close");
  const disconnected = () => diagnostics.record("browser disconnected");
  page.on("request", requested);
  page.on("response", responded);
  page.on("requestfailed", failed);
  page.on("requestfinished", finished);
  page.on("framenavigated", navigated);
  page.on("load", loaded);
  page.on("domcontentloaded", dom);
  page.on("crash", crashed);
  page.on("close", pageClosed);
  page.on("pageerror", errored);
  context.on("close", contextClosed);
  browser.on("disconnected", disconnected);
  let observing = true;
  return () => {
    if (!observing) return;
    observing = false;
    page.off("request", requested);
    page.off("response", responded);
    page.off("requestfailed", failed);
    page.off("requestfinished", finished);
    page.off("framenavigated", navigated);
    page.off("load", loaded);
    page.off("domcontentloaded", dom);
    page.off("crash", crashed);
    page.off("close", pageClosed);
    page.off("pageerror", errored);
    context.off("close", contextClosed);
    browser.off("disconnected", disconnected);
  };
}

type StoragePageCase<T> = {
  diagnostics: NavigationDiagnostics;
  page: NavigationPage;
  context: ContextEvents;
  browser: BrowserEvents;
  target: string;
  caseName: string;
  report: (diagnostic: string) => void;
  run: () => Promise<T>;
};

/** Navigate, then run the case. The page stays observed until the case settles: a page that
 * crashes or closes under `run` only says "has been closed" in the rejection. */
export async function runStoragePage<T>({
  diagnostics,
  page,
  context,
  browser,
  target,
  caseName,
  report,
  run,
}: StoragePageCase<T>): Promise<T> {
  const stop = observeNavigation(diagnostics, page, context, browser);
  try {
    await navigateTestPage(page, target, { timeout: browserNavigationTimeoutMs });
    diagnostics.record("case start");
    return await run();
  } catch (error) {
    try {
      report(diagnostics.report(caseName));
    } catch {}
    throw error;
  } finally {
    stop();
  }
}
