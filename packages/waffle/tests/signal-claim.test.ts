import { expect, test } from "bun:test";
import { controlStore } from "../proc/control.ts";
import { claimOutcome } from "../proc/outcome.ts";
import {
  claimedSignalPending,
  createLocalSignalTransport,
  publishSignal,
  setSignalDisposition,
  SignalClaim,
  SignalDisposition,
} from "../proc/signals.ts";
import { ProcessExitKind, Signal } from "../proc/types.ts";

// The main image claims the process's catchable signals; any other image sees only process-wide
// work. A kill reaches both, from the moment it is requested, before its outcome is written.

test("a caught signal is pending for the main image only", () => {
  const signals = createLocalSignalTransport();
  setSignalDisposition(signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
  publishSignal(signals.signalState, Signal.SIGUSR1);
  expect(claimedSignalPending(SignalClaim.MAIN, signals)).toBe(true);
  expect(claimedSignalPending(SignalClaim.PROCESS_WIDE, signals)).toBe(false);
});

test("a SIGKILL request is pending for every image before its outcome is written", () => {
  const signals = createLocalSignalTransport();
  // The request word is written first; another thread may look before the outcome is claimed.
  controlStore(signals.requestedSignal, 0, Signal.SIGKILL);
  expect(claimedSignalPending(SignalClaim.MAIN, signals)).toBe(true);
  expect(claimedSignalPending(SignalClaim.PROCESS_WIDE, signals)).toBe(true);
});

test("a signaled outcome is pending for every image", () => {
  const signals = createLocalSignalTransport();
  claimOutcome(signals.outcome, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGTERM });
  expect(claimedSignalPending(SignalClaim.MAIN, signals)).toBe(true);
  expect(claimedSignalPending(SignalClaim.PROCESS_WIDE, signals)).toBe(true);
});

test("an exited outcome is not a pending signal", () => {
  const signals = createLocalSignalTransport();
  claimOutcome(signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 });
  expect(claimedSignalPending(SignalClaim.PROCESS_WIDE, signals)).toBe(false);
});
