import { join } from "node:path";
import type { Page } from "playwright";
import { runPageSuite, type HostCase } from "@waffle-os/runtime/testing/page-runner";
import { scriptProbeLimitMs } from "@waffle-os/runtime/testing/page-runner/playwright";
import { OriginalKeyDriver } from "./key-press-controls.js";
import { keyPressAdapter } from "./key-press-suite.js";
import { keyControlId, keyControls, type KeyEffect } from "./key-press-observation.js";
import type { DriverPressControl } from "../../testing/page-runner/driver.js";
import { record, type HostKey } from "../../testing/page-runner/protocol.js";

export const heldGuardModes = ["release", "cancel"] as const;
export type HeldGuardMode = (typeof heldGuardModes)[number];

/** The hosted press whose pre-dispatch guard reply is held: ArrowUp on the primary control. */
const HELD_PRESS = 1;

/** Thrown by the page while the cancelled press's guard reply is held; the host fails the case. */
const CANCEL_MARKER = "HELD_GUARD_CANCEL";

/**
 * Holds the reply of the first Page evaluation after the selected hosted press starts, which is
 * that press's pre-dispatch guard. The page has already run the guard; only its answer waits.
 * `release` lets the answer go after the driver's probe bound and before the operation deadline.
 * `cancel` makes the page report an error, which aborts the owning operation long before its
 * deadline, and lets the answer go once that abort is observed.
 */
class HeldGuardDriver extends OriginalKeyDriver {
  private readonly wrapped = new WeakSet<Page>();
  private presses = 0;
  private gate: ((page: Page) => Promise<void>) | undefined;
  held = 0;
  /** How the driver's script call for the held guard settled. */
  guardReply: "fulfilled" | "rejected" | undefined;
  sends = 0;
  heldPressSends = 0;
  releasedAfterAbort: boolean | undefined;

  constructor(
    engine: "chromium" | "firefox",
    scratch: string,
    reference: KeyEffect[] | undefined,
    private readonly mode: HeldGuardMode,
  ) {
    super(engine, scratch, reference);
  }

  protected override current(): Page {
    const page = super.current();
    if (!this.wrapped.has(page)) this.holdReplies(page);
    return page;
  }

  override press(key: HostKey, control: DriverPressControl): Promise<void> {
    const held = this.presses++ === HELD_PRESS;
    if (held) this.gate = (page) => this.release(page, control.signal);
    return super.press(key, {
      signal: control.signal,
      dispatch: (send) =>
        control.dispatch(() => {
          this.sends++;
          if (held) this.heldPressSends++;
          return send();
        }),
    });
  }

  private holdReplies(page: Page): void {
    this.wrapped.add(page);
    const evaluate = page.evaluate.bind(page);
    page.evaluate = (async (...args: Parameters<Page["evaluate"]>) => {
      const value: unknown = await Reflect.apply(evaluate, page, args);
      const gate = this.gate;
      this.gate = undefined;
      if (!gate) return value;
      this.held++;
      await gate(page);
      return value;
    }) as Page["evaluate"];
  }

  override async script(source: string, signal: AbortSignal, until?: number): Promise<unknown> {
    const before = this.held;
    try {
      const value = await super.script(source, signal, until);
      if (this.held > before) this.guardReply = "fulfilled";
      return value;
    } catch (error) {
      if (this.held > before) this.guardReply = "rejected";
      throw error;
    }
  }

  private async release(page: Page, signal: AbortSignal): Promise<void> {
    if (this.mode === "release")
      return new Promise((resolve) => setTimeout(resolve, scriptProbeLimitMs + 1000));
    // The gate is already taken, so this evaluation is not held.
    await page.evaluate((marker) => {
      setTimeout(() => {
        throw new Error(marker);
      });
    }, CANCEL_MARKER);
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

/** One press on the primary control; the owning operation aborts while its guard is held. */
async function cancelledPress(host: HostCase): Promise<unknown> {
  const item = keyControls[HELD_PRESS]!;
  for (const [index, other] of keyControls.entries()) {
    if (index === HELD_PRESS) break;
    await host.task(
      `window.__keyControl.setup('primary',${JSON.stringify(other.value)},${other.position},false);`,
    );
    await host.press(other.key);
  }
  await host.task(
    `window.__keyControl.setup('primary',${JSON.stringify(item.value)},${item.position},false);`,
  );
  await host.script("window.__keyControl.assertFocus('primary');");
  await host.press(item.key);
  throw new Error("Cancelled press returned");
}

function cancelAdapter() {
  return {
    ...keyPressAdapter(),
    inventory: () => [
      { id: keyControlId, label: "held guard cancel", request: () => null, drive: cancelledPress },
    ],
  };
}

function cleanupConfirmed(cleanup: Record<string, unknown>): boolean {
  return !Object.values(cleanup).some((step) => record(step) && step.status === "unconfirmed");
}

function releaseFailure(driver: HeldGuardDriver, result: Awaited<ReturnType<typeof runPageSuite>>) {
  if (result.exit !== 0 || !result.runComplete) return "late guard reply failed the run";
  if (driver.held !== 1) return `held ${driver.held} guard replies`;
  if (driver.heldPressSends !== 1) return `held press sent ${driver.heldPressSends} key pairs`;
  if (driver.guardReply !== "fulfilled") return `held guard reply ${driver.guardReply}`;
  if (!cleanupConfirmed(result.cleanup)) return "cleanup was not confirmed";
  return undefined;
}

function cancelFailure(driver: HeldGuardDriver, result: Awaited<ReturnType<typeof runPageSuite>>) {
  if (result.exit === 0) return "cancelled press passed";
  if (
    !result.failures.some(
      (failure) => failure.category === "page-error" && failure.detail.includes(CANCEL_MARKER),
    )
  )
    return "the page error did not fail the case";
  if (driver.held !== 1) return `held ${driver.held} guard replies`;
  if (driver.releasedAfterAbort !== true) return "guard reply was not held until abort";
  if (driver.guardReply !== "fulfilled") return `held guard reply ${driver.guardReply}`;
  if (driver.heldPressSends !== 0) return `cancelled press sent ${driver.heldPressSends} key pairs`;
  if (driver.sends !== HELD_PRESS) return `sent ${driver.sends} key pairs before the held press`;
  if (result.cleanup.session.status !== "confirmed")
    return "driver session was not confirmed after the late reply";
  return undefined;
}

export async function keyPressHeldGuardControl(
  engine: "chromium" | "firefox",
  mode: HeldGuardMode,
  root: string,
): Promise<void> {
  let driver: HeldGuardDriver | undefined;
  const reference = mode === "release" ? ([] as KeyEffect[]) : undefined;
  const adapter = reference ? keyPressAdapter(reference) : cancelAdapter();
  const result = await runPageSuite(
    adapter,
    (scratch) => (driver = new HeldGuardDriver(engine, scratch, reference, mode)),
    {
      scratchRoot: process.env.STORAGE_SCRATCH_ROOT,
      resultPath: join(root, `key-press-held-guard-${mode}-${engine}.json`),
    },
  );
  if (!driver) throw new Error("Held guard driver was not created");
  const failure =
    mode === "release" ? releaseFailure(driver, result) : cancelFailure(driver, result);
  const evidence = {
    engine,
    mode,
    held: driver.held,
    sends: driver.sends,
    heldPressSends: driver.heldPressSends,
    releasedAfterAbort: driver.releasedAfterAbort,
    guardReply: driver.guardReply,
    exit: result.exit,
    failures: result.failures,
    cleanup: result.cleanup,
  };
  if (failure)
    throw new Error(`Held guard ${mode} control: ${failure}: ${JSON.stringify(evidence)}`);
  console.log(JSON.stringify(evidence));
}
