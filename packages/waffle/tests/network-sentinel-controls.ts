import { NetworkDesktopDriver, sentinelPoll } from "./network-desktop-driver.js";

export const sentinelGateModes = ["sentinel-late", "sentinel-held"] as const;
export type SentinelGateMode = (typeof sentinelGateModes)[number];
export type SentinelEngine = "chromium" | "firefox" | "webkit";

/** Past the stop path's former 2-second sentinel bound and inside the host's verification bound. */
const LATE_REPLY_MS = 3000;

function isDoneSentinel(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && "kind" in value && value.kind === "done");
}

/**
 * Holds the first completed sentinel poll reply after the first navigation, which is the stop-time
 * proof. The page has already answered; only the reply waits. `sentinel-late` releases it after
 * `LATE_REPLY_MS`. `sentinel-held` releases it once the poll's own signal aborts.
 */
export class SentinelGateDriver extends NetworkDesktopDriver {
  private navigated = false;
  held = 0;
  releasedAfterAbort: boolean | undefined;

  constructor(
    engine: SentinelEngine,
    scratch: string,
    private readonly mode: SentinelGateMode,
  ) {
    super(engine, scratch);
  }

  override async navigate(url: string, signal: AbortSignal): Promise<void> {
    await super.navigate(url, signal);
    this.navigated = true;
  }

  override async script(source: string, signal: AbortSignal): Promise<unknown> {
    const value = await super.script(source, signal);
    if (!this.navigated || source !== sentinelPoll || this.held || !isDoneSentinel(value))
      return value;
    this.held++;
    await this.release(signal);
    return value;
  }

  private release(signal: AbortSignal): Promise<void> {
    if (this.mode === "sentinel-late")
      return new Promise((resolve) => setTimeout(resolve, LATE_REPLY_MS));
    return new Promise((resolve) => {
      const done = () => {
        this.releasedAfterAbort = signal.aborted;
        resolve();
      };
      if (signal.aborted) return done();
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

type Cleanup = Record<string, unknown>;
type Failure = { category: string; detail: string };

function status(cleanup: Cleanup, step: string): unknown {
  const value = cleanup[step];
  return value && typeof value === "object" && "status" in value ? value.status : undefined;
}

function shutdownFailure(cleanup: Cleanup): string | undefined {
  for (const step of ["session", "launcher", "scratch"])
    if (status(cleanup, step) !== "confirmed")
      return `${step} cleanup was ${status(cleanup, step)}`;
  return undefined;
}

function snapshotFailure(snapshot: string | undefined): string | undefined {
  if (snapshot === undefined) return "no stop-time sentinel snapshot matched";
  const parsed: unknown = JSON.parse(snapshot);
  if (!parsed || typeof parsed !== "object") return "malformed sentinel snapshot";
  const { identity, keys } = parsed as { identity?: unknown; keys?: unknown };
  if (typeof identity !== "string" || !identity) return "sentinel Worker identity missing";
  if (!Array.isArray(keys) || !keys.some((key) => String(key).startsWith("foreign-sentinel-")))
    return "sentinel cache keys missing";
  return undefined;
}

/** Why the finished run contradicts the mode's expected outcome, or undefined if it matches. */
export function sentinelGateFailure(
  mode: SentinelGateMode,
  driver: SentinelGateDriver,
  result: { exit: number; failures: Failure[]; cleanup: Cleanup },
): string | undefined {
  if (driver.held !== 1) return `held ${driver.held} sentinel replies`;
  const shutdown = shutdownFailure(result.cleanup);
  if (shutdown) return shutdown;
  if (mode === "sentinel-late") {
    if (result.exit !== 0) return "a late sentinel reply failed the run";
    return snapshotFailure(driver.verified);
  }
  if (result.exit === 0) return "a held sentinel reply passed the run";
  if (driver.releasedAfterAbort !== true) return "sentinel reply was not held until abort";
  if (driver.verified !== undefined) return "a held sentinel reply verified the snapshot";
  const categories = result.failures.map((failure) => failure.category);
  if (categories.length !== 1 || categories[0] !== "cleanup-verification")
    return `failure categories ${JSON.stringify(categories)}`;
  return undefined;
}
