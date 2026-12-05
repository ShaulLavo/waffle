import { expect, test } from "bun:test";
import { TaggedCells, controlLoad } from "../proc/control.js";
import { outcomeWord, readOutcome } from "../proc/outcome.js";
import {
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalDisposition,
  SignalMaskHow,
  blockedPendingSignals,
  changeSignalMask,
  createSignalState,
  initializeSpawnSignals,
  publishSignal,
  requestSignal,
  resetImageSignals,
  setSignalDisposition,
  signalMask,
  snapshotSpawnSignals,
  signalPending,
  takeSignal,
  type SignalTransport,
} from "../proc/signals.js";

const { BLOCK, UNBLOCK, SETMASK } = SignalMaskHow;
const { DEFAULT, IGNORE, HANDLE } = SignalDisposition;
const set = (...signals: number[]) =>
  signals.reduce((bits, signal) => bits | (1n << BigInt(signal - 1)), 0n);

/** Cells that run one step of the other side just before the next CAS on a chosen cell, that
 * is, between that writer's load and its CAS. */
class SteppedCells extends TaggedCells {
  private pending?: { readonly cell: number; readonly step: () => void };
  constructor() {
    // Every cell carries this incarnation's identity tag over a zero value.
    super(new BigInt64Array(new SharedArrayBuffer(65 * 8)).fill(1n << 32n), 1);
  }
  override compareExchange(index: number, expected: number, replacement: number): number {
    const pending = this.pending;
    if (pending?.cell === index) {
      this.pending = undefined;
      pending.step();
    }
    return super.compareExchange(index, expected, replacement);
  }
  /** Run `step` before the next CAS on `cell` made inside `run`, and require that it ran. */
  interleave<T>(cell: number, step: () => void, run: () => T): T {
    this.pending = { cell, step };
    const result = run();
    expect(this.pending).toBeUndefined();
    return result;
  }
}

function transport(): SignalTransport & { readonly signalState: SteppedCells } {
  return {
    signalState: new SteppedCells(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
  };
}

test("a blocked default SIGINT stays pending without an outcome and acts on unblock", () => {
  const signals = transport();
  const state = signals.signalState;
  expect(changeSignalMask(state, BLOCK, set(2)).previous).toBe(0n);
  expect(requestSignal(signals, 2)).toEqual({ action: "blocked", outcome: null });
  expect(controlLoad(state, 2)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED);
  expect(controlLoad(signals.interrupt, 0)).toBe(0);
  expect(blockedPendingSignals(state)).toBe(set(2));
  // A repeated delivery coalesces into the same pending bit.
  expect(requestSignal(signals, 2).action).toBe("blocked");
  const change = changeSignalMask(state, UNBLOCK, set(2));
  expect(change).toEqual({ previous: set(2), fatal: 2 });
  // The claiming CAS consumed the delivery: it authorizes one claim only.
  expect(controlLoad(state, 2)).toBe(DEFAULT);
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(0);
});

test("a blocked handled signal is invisible to dequeue and waits until unblocked", () => {
  const signals = transport();
  const state = signals.signalState;
  setSignalDisposition(state, 10, HANDLE, signals.interrupt);
  changeSignalMask(state, BLOCK, set(10), signals.interrupt);
  expect(requestSignal(signals, 10).action).toBe("blocked");
  expect(takeSignal(state, signals.interrupt)).toBe(0);
  expect(signalPending(signals)).toBe(false);
  expect(controlLoad(signals.interrupt, 0)).toBe(0);
  expect(changeSignalMask(state, UNBLOCK, set(10), signals.interrupt).fatal).toBe(0);
  // Unblocking re-arms the wake hint, so the image dequeues before sigprocmask returns.
  expect(controlLoad(signals.interrupt, 0)).toBe(10);
  expect(signalPending(signals)).toBe(true);
  expect(takeSignal(state, signals.interrupt)).toBe(10);
  expect(takeSignal(state, signals.interrupt)).toBe(0);
});

test("disposition changes keep or discard a blocked pending delivery", () => {
  const state = createSignalState();
  changeSignalMask(state, SETMASK, set(2, 15, 17));
  for (const signal of [2, 15, 17]) setSignalDisposition(state, signal, HANDLE);
  for (const signal of [2, 15, 17]) expect(publishSignal(state, signal)).toBe("blocked");
  // HANDLE to a terminating default, and back, keeps the delivery and claims nothing.
  expect(setSignalDisposition(state, 2, DEFAULT)).toBe(false);
  expect(controlLoad(state, 2)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED);
  expect(setSignalDisposition(state, 2, HANDLE)).toBe(false);
  expect(controlLoad(state, 2)).toBe(HANDLE | SIGNAL_PENDING | SIGNAL_BLOCKED);
  // SIG_IGN discards it even though it is blocked.
  expect(setSignalDisposition(state, 15, IGNORE)).toBe(false);
  expect(controlLoad(state, 15)).toBe(IGNORE | SIGNAL_BLOCKED);
  // SIG_DFL for a signal whose default ignores it discards it too.
  expect(setSignalDisposition(state, 17, DEFAULT)).toBe(false);
  expect(controlLoad(state, 17)).toBe(DEFAULT | SIGNAL_BLOCKED);
  expect(blockedPendingSignals(state)).toBe(set(2));
  expect(changeSignalMask(state, SETMASK, 0n)).toEqual({ previous: set(2, 15, 17), fatal: 0 });
  expect(takeSignal(state)).toBe(2);
});

test("unblocking discards a delivery the disposition ignores", () => {
  const state = createSignalState();
  changeSignalMask(state, BLOCK, set(1, 17));
  setSignalDisposition(state, 1, IGNORE);
  // Blocked signals stay pending whatever their disposition, as on Linux.
  expect(publishSignal(state, 1)).toBe("blocked");
  expect(publishSignal(state, 17)).toBe("blocked");
  expect(blockedPendingSignals(state)).toBe(set(1, 17));
  expect(changeSignalMask(state, UNBLOCK, set(1, 17)).fatal).toBe(0);
  expect(controlLoad(state, 1)).toBe(IGNORE);
  expect(controlLoad(state, 17)).toBe(DEFAULT);
  // Unblocked, the same signals are discarded at publication.
  expect(publishSignal(state, 1)).toBe("ignore");
  expect(publishSignal(state, 17)).toBe("ignore");
});

test("SIGKILL and SIGSTOP cannot be blocked and the mask operations follow sigprocmask", () => {
  const state = createSignalState();
  const all = (1n << 64n) - 1n;
  expect(changeSignalMask(state, SETMASK, all).previous).toBe(0n);
  // Masking them is a silent no-op; bits 32 and 33 name no signal.
  const expected = all & ~set(9, 19) & ~(3n << 31n);
  expect(signalMask(state)).toBe(expected);
  expect(publishSignal(state, 9)).toBe("default");
  expect(changeSignalMask(state, UNBLOCK, set(2, 64)).previous).toBe(expected);
  expect(signalMask(state)).toBe(expected & ~set(2, 64));
  expect(changeSignalMask(state, BLOCK, set(64)).previous).toBe(expected & ~set(2, 64));
  expect(signalMask(state)).toBe(expected & ~set(2));
  expect(changeSignalMask(state, SETMASK, set(3)).previous).toBe(expected & ~set(2));
  expect(signalMask(state)).toBe(set(3));
  expect(() => changeSignalMask(state, 3, 0n)).toThrow("invalid signal mask operation");
  expect(signalMask(state)).toBe(set(3));
});

test("a stale classification cannot claim: discard then unblock claims nothing", () => {
  const signals = transport();
  const state = signals.signalState;
  changeSignalMask(state, BLOCK, set(2));
  // The publisher loads a blocked default SIGINT. Before its CAS, the image discards any
  // delivery with SIG_IGN and unblocks. The publisher's CAS fails, and it reclassifies.
  const result = state.interleave(
    2,
    () => {
      setSignalDisposition(state, 2, IGNORE);
      expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(0);
    },
    () => requestSignal(signals, 2),
  );
  expect(result).toEqual({ action: "ignore", outcome: null });
  expect(readOutcome(signals.outcome)).toBeNull();
  expect(controlLoad(state, 2)).toBe(IGNORE);
});

test("a published delivery discarded before unblocking never claims", () => {
  const signals = transport();
  const state = signals.signalState;
  changeSignalMask(state, BLOCK, set(2));
  expect(requestSignal(signals, 2).action).toBe("blocked");
  setSignalDisposition(state, 2, IGNORE);
  setSignalDisposition(state, 2, DEFAULT);
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(0);
  expect(readOutcome(signals.outcome)).toBeNull();
});

test("a publisher retrying across discard, restore and re-block sees the current delivery", () => {
  const signals = transport();
  const state = signals.signalState;
  changeSignalMask(state, BLOCK, set(2));
  const first = state.interleave(
    2,
    () => {
      // The image discards with SIG_IGN, restores SIG_DFL and keeps SIGINT blocked; a second
      // publisher's delivery is now the current one.
      setSignalDisposition(state, 2, IGNORE);
      setSignalDisposition(state, 2, DEFAULT);
      expect(publishSignal(state, 2)).toBe("blocked");
    },
    () => requestSignal(signals, 2),
  );
  expect(first.action).toBe("blocked");
  expect(readOutcome(signals.outcome)).toBeNull();
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(2);
});

test("the unblock and the publication interleave in either order with one claim", () => {
  // Unblock lands between the publisher's load and CAS: the publisher's retry claims.
  const early = transport();
  changeSignalMask(early.signalState, BLOCK, set(15));
  const published = early.signalState.interleave(
    15,
    () => expect(changeSignalMask(early.signalState, UNBLOCK, set(15)).fatal).toBe(0),
    () => requestSignal(early, 15),
  );
  expect(published.action).toBe("default");
  expect(readOutcome(early.outcome)).toMatchObject({ kind: "signaled", code: 15 });

  // Publication lands between the unblock's load and CAS: the unblock's retry claims.
  const late = transport();
  changeSignalMask(late.signalState, BLOCK, set(15));
  const change = late.signalState.interleave(
    15,
    () => expect(requestSignal(late, 15).action).toBe("blocked"),
    () => changeSignalMask(late.signalState, UNBLOCK, set(15)),
  );
  expect(change.fatal).toBe(15);
  expect(readOutcome(late.outcome)).toBeNull();
  expect(controlLoad(late.signalState, 15)).toBe(DEFAULT);
});

test("exec keeps a handled blocked pending signal pending and blocked, with no claim", () => {
  const signals = transport();
  const state = signals.signalState;
  setSignalDisposition(state, 10, HANDLE, signals.interrupt);
  changeSignalMask(state, BLOCK, set(10), signals.interrupt);
  expect(requestSignal(signals, 10).action).toBe("blocked");
  expect(resetImageSignals(state, signals.interrupt)).toBe(0);
  expect(controlLoad(state, 10)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED);
  expect(changeSignalMask(state, UNBLOCK, set(10)).fatal).toBe(10);
});

test("exec keeps a blocked default SIGINT pending, and unblocking it later claims", () => {
  const signals = transport();
  const state = signals.signalState;
  changeSignalMask(state, BLOCK, set(2));
  expect(requestSignal(signals, 2).action).toBe("blocked");
  expect(resetImageSignals(state, signals.interrupt)).toBe(0);
  expect(controlLoad(state, 2)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED);
  expect(changeSignalMask(state, UNBLOCK, set(2)).fatal).toBe(2);
});

test("exec keeps a blocked SIGCHLD pending, and unblocking it later discards it", () => {
  const signals = transport();
  const state = signals.signalState;
  setSignalDisposition(state, 17, HANDLE, signals.interrupt);
  changeSignalMask(state, BLOCK, set(17), signals.interrupt);
  expect(requestSignal(signals, 17).action).toBe("blocked");
  expect(resetImageSignals(state, signals.interrupt)).toBe(0);
  expect(controlLoad(state, 17)).toBe(DEFAULT | SIGNAL_PENDING | SIGNAL_BLOCKED);
  expect(blockedPendingSignals(state)).toBe(set(17));
  expect(changeSignalMask(state, UNBLOCK, set(17)).fatal).toBe(0);
  expect(controlLoad(state, 17)).toBe(DEFAULT);
  expect(readOutcome(signals.outcome)).toBeNull();
});

test("exec of an unblocked handled pending terminating signal claims at once", () => {
  const signals = transport();
  const state = signals.signalState;
  setSignalDisposition(state, 15, HANDLE, signals.interrupt);
  expect(requestSignal(signals, 15).action).toBe("handled");
  expect(resetImageSignals(state, signals.interrupt)).toBe(15);
  expect(controlLoad(state, 15)).toBe(DEFAULT);
});

test("spawn attributes set the child's mask or inherit the parent's", () => {
  const parent = createSignalState();
  changeSignalMask(parent, SETMASK, set(2, 3));
  const inherited = createSignalState();
  initializeSpawnSignals(inherited, signalMask(parent), {});
  expect(signalMask(inherited)).toBe(set(2, 3));
  const chosen = createSignalState();
  initializeSpawnSignals(chosen, signalMask(parent), {
    signalMask: [15, 64],
    signalDefaults: [2, 10],
  });
  expect(signalMask(chosen)).toBe(set(15, 64));
  expect(controlLoad(chosen, 2)).toBe(DEFAULT);
  expect(controlLoad(chosen, 15)).toBe(DEFAULT | SIGNAL_BLOCKED);
  expect(() => snapshotSpawnSignals({ signalDefaults: [32] })).toThrow("invalid signal");
  expect(() => snapshotSpawnSignals({ signalMask: [0] })).toThrow("invalid signal");
});
