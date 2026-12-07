import type { SuiteResult } from "@waffle-os/runtime/testing/page-runner";
import { NetworkDesktopDriver, sentinelPoll } from "./network-desktop-driver.js";
import type { NetworkTarget } from "./network-page-contract.js";

export const sentinelGateModes = ["sentinel-late", "sentinel-held"] as const;
export type SentinelGateMode = (typeof sentinelGateModes)[number];
export type SentinelEngine = Exclude<NetworkTarget, "ios-safari">;

/** Past the stop path's former 2-second sentinel bound and inside the host's verification bound. */
const LATE_REPLY_MS = 3000;
const VERIFY_TIMEOUT_DETAIL = "Error: driver cleanup verification timed out";

function isDoneSentinel(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && "kind" in value && value.kind === "done");
}

/**
 * Gates the first stop-time sentinel poll after the first navigation. `sentinel-late` keeps the
 * poll pending across `LATE_REPLY_MS` before reading, exercising the former 2-second bound.
 * `sentinel-held` holds the first completed reply until the poll's own signal aborts, verifying
 * that an aborted verification never accepts a late snapshot.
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
    if (this.navigated && source === sentinelPoll && !this.held && this.mode === "sentinel-late") {
      this.held++;
      await this.release(signal);
      return { kind: "pending" };
    }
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

function shutdownFailure(cleanup: SuiteResult["cleanup"]): string | undefined {
  for (const step of ["session", "launcher", "scratch"] as const)
    if (cleanup[step].status !== "confirmed") return `${step} cleanup was ${cleanup[step].status}`;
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
  result: SuiteResult,
): string | undefined {
  if (driver.held !== 1) return `held ${driver.held} sentinel replies`;
  const shutdown = shutdownFailure(result.cleanup);
  if (shutdown) return shutdown;
  if (mode === "sentinel-late") {
    if (result.exit !== 0) return "a late sentinel reply failed the run";
    return snapshotFailure(driver.verified);
  }
  if (result.exit !== 2) return `expected exit 2 for held sentinel reply, got ${result.exit}`;
  if (driver.releasedAfterAbort !== true) return "sentinel reply was not held until abort";
  if (driver.verified !== undefined) return "a held sentinel reply verified the snapshot";
  if (result.failures.length !== 1)
    return `failure categories ${JSON.stringify(result.failures.map((failure) => failure.category))}`;
  const [failure] = result.failures;
  if (failure?.category !== "cleanup-verification")
    return `failure categories ${JSON.stringify([failure?.category])}`;
  if (failure.detail !== VERIFY_TIMEOUT_DETAIL) return `unexpected detail ${failure.detail}`;
  return undefined;
}
