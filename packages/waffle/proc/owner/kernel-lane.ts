import {
  AuthorityOpcode,
  DoorbellState,
  ERRNO_OWNER_LOST,
  LANE_CONTROL_BYTES,
  LaneState,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FRAME_LEN,
  WORD_GUEST_FRAME_SEQ,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WAIT_SEQ,
} from "../../vfs/transport/lane-layout.js";
import { posixToWasiErrno } from "../../vfs/wasi/errno-map.js";
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  Int32ArrayConstructor,
  PromiseConstructor,
} from "../intrinsics.js";
import { ProcessError } from "../types.js";
import { SequenceWait, WakeTick } from "./wake.js";

/** Longest park on the reply sequence before a recheck: WebKit can lose a waitAsync wake. */
const REPLY_RECHECK_MS = 250;
/** Int32 word where the lane's 64 KiB payload starts, after the 4 KiB control header. */
const PAYLOAD_WORD = LANE_CONTROL_BYTES / 4;
/** The fds of every reply other than a successful clone, which no caller reads. */
const NO_FDS: number[] = [];
/**
 * Test barriers; production passes none. `publishing` sits between the state read and the
 * publication CAS, `waiting` before each reply park, and `held` marks an exit that waits for the
 * kernel stop.
 */
export type KernelLaneStep = "publishing" | "waiting" | "held";

/**
 * The kernel was lost under a call. `published` says the kernel may have taken the request:
 * a clone it took may own a pending record and its descriptions until the kernel stops.
 */
export class KernelLaneLost extends ProcessError {
  constructor(readonly published: boolean) {
    super(29, "filesystem kernel is lost");
  }
}

type Reply =
  | { readonly kind: "done"; readonly errno: number; readonly fds: number[] }
  | { readonly kind: "lost"; readonly published: boolean };

/**
 * The process owner's authority lane on the filesystem kernel: the guest client's framing,
 * doorbell and sequence-before-state reply wait, without a port. Calls run one at a time. The
 * lane's epoch word is a durable loss latch: the page clears it before it marks the lane lost.
 * Loss settles clones at once; an exit stays pending until `stopped`, the page's proof that the
 * kernel Worker and every record it owned are gone. `stopped` also drops the lane's view and
 * resolves once no call still holds one, so the page can then let the lane and its charge go.
 */
export class LaneKernel {
  /** The whole lane: control words, then the payload. Dropped once the kernel is stopped. */
  private ctrl: Int32Array | undefined;
  private tail: Promise<void> = PromiseConstructor.resolve();
  private incarnation = 0;
  private lost = false;
  private resolveStop!: () => void;
  private readonly stop = new PromiseConstructor<void>((resolve) => {
    this.resolveStop = resolve;
  });
  /** The reply sequence's untimed wait; dropped with the lane's view. */
  private sequence: SequenceWait | undefined;
  private wakeReply: (() => void) | undefined;

  constructor(
    sab: SharedArrayBuffer,
    private readonly epoch: number,
    private readonly barrier?: (step: KernelLaneStep) => Promise<void> | void,
    /** The owner's shared backstop. Tests slow it past their hang cap, so no outcome needs it. */
    private readonly tick = new WakeTick(REPLY_RECHECK_MS),
  ) {
    this.ctrl = new Int32ArrayConstructor(sab);
    this.sequence = new SequenceWait(this.ctrl, WORD_WAIT_SEQ);
  }

  spawnFds(parentPid: number, childPid: number, fds: readonly number[]): Promise<number[]> {
    return this.turn(async () => {
      const reply = await this.call(AuthorityOpcode.SPAWN_FDS, parentPid, childPid, fds);
      if (reply.kind === "lost") throw new KernelLaneLost(reply.published);
      if (reply.errno !== 0) throw kernelError(reply.errno, "SPAWN_FDS failed");
      return reply.fds;
    });
  }

  /** Resolves once the record is gone: on the kernel's reply, or after loss only on `stopped`. */
  async exitProcess(pid: number): Promise<void> {
    const reply = await this.turn(() => this.call(AuthorityOpcode.EXIT_PROCESS, pid, 0, []));
    if (reply.kind !== "lost") {
      if (reply.errno !== 0) throw kernelError(reply.errno, "EXIT_PROCESS failed");
      return;
    }
    void this.barrier?.("held");
    return this.stop;
  }

  /**
   * The page stopped the kernel Worker: every record is gone, so held exits resolve. Resolves once
   * every call has settled: each sees the loss at its next check and drops its view of the lane.
   */
  stopped(): Promise<void> {
    this.lost = true;
    // A call parked on the reply rechecks now, sees the loss and lets its view go.
    this.sequence?.disarm();
    this.wakeReply?.();
    this.ctrl = undefined;
    this.sequence = undefined;
    this.resolveStop();
    return this.tail;
  }

  /** Lane use is serial; a call that sees loss frees its turn before waiting for the stop. */
  private turn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private isLost(): boolean {
    const ctrl = this.ctrl;
    if (!ctrl || atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== this.epoch) this.lost = true;
    return this.lost;
  }

  private async call(
    opcode: number,
    arg0: number,
    arg1: number,
    fds: readonly number[],
  ): Promise<Reply> {
    const ctrl = this.ctrl;
    if (!ctrl || this.isLost()) return { kind: "lost", published: false };
    const inc = ++this.incarnation;
    frame(ctrl, inc, opcode, arg0, arg1, fds);
    if (this.isLost()) return { kind: "lost", published: false };
    const state = atomicsLoad(ctrl, WORD_STATE);
    if (state !== LaneState.IDLE && state !== LaneState.DONE)
      return { kind: "lost", published: false };
    await this.barrier?.("publishing");
    // Never a plain store: a loss after the read above already wrote OWNER_LOST, and the CAS
    // cannot undo it.
    if (atomicsCompareExchange(ctrl, WORD_STATE, state, LaneState.REQUEST_READY) !== state)
      return { kind: "lost", published: false };
    if (this.isLost()) return { kind: "lost", published: true };
    if (
      atomicsCompareExchange(
        ctrl,
        WORD_DOORBELL_STATE,
        DoorbellState.IDLE,
        DoorbellState.SCHEDULED,
      ) === DoorbellState.IDLE
    )
      atomicsNotify(ctrl, WORD_DOORBELL_STATE, 1);
    return this.reply(ctrl, inc, opcode === AuthorityOpcode.SPAWN_FDS);
  }

  /** Sequence before state, then the epoch: a reply or a loss after the read changes the sequence. */
  private async reply(ctrl: Int32Array, inc: number, clone: boolean): Promise<Reply> {
    while (true) {
      const seq = atomicsLoad(ctrl, WORD_WAIT_SEQ);
      const state = atomicsLoad(ctrl, WORD_STATE);
      if (state === LaneState.DONE && atomicsLoad(ctrl, WORD_REPLY_INCARNATION) === inc) {
        // A reply read under a cleared epoch belongs to a lost kernel.
        const errno = atomicsLoad(ctrl, WORD_ERRNO);
        if (this.isLost() || errno === ERRNO_OWNER_LOST) return { kind: "lost", published: true };
        // Only a successful clone wrote fds; an error leaves the previous reply's count.
        if (errno !== 0 || !clone) return { kind: "done", errno, fds: NO_FDS };
        const count = atomicsLoad(ctrl, WORD_RES_LO);
        return {
          kind: "done",
          errno,
          fds: Array.from(ctrl.subarray(PAYLOAD_WORD, PAYLOAD_WORD + count)),
        };
      }
      if (state === LaneState.OWNER_LOST || this.isLost()) return { kind: "lost", published: true };
      await this.barrier?.("waiting");
      const sequence = this.sequence;
      if (!sequence) return { kind: "lost", published: true };
      await this.waitReply(sequence, seq);
    }
  }

  private waitReply(sequence: SequenceWait, seq: number): Promise<void> {
    const unwatch = sequence.watch(seq, () => finish());
    if (!unwatch) return PromiseConstructor.resolve();
    const waiter = PromiseConstructor.withResolvers<void>();
    let settled = false;
    const untick = this.tick.subscribe(() => finish());
    const finish = () => {
      if (settled) return;
      settled = true;
      if (this.wakeReply === finish) this.wakeReply = undefined;
      unwatch();
      untick();
      waiter.resolve();
    };
    this.wakeReply = finish;
    return waiter.promise;
  }
}

function frame(
  ctrl: Int32Array,
  inc: number,
  opcode: number,
  arg0: number,
  arg1: number,
  fds: readonly number[],
): void {
  ctrl.set(fds, PAYLOAD_WORD);
  atomicsStore(ctrl, WORD_OPCODE, opcode);
  atomicsStore(ctrl, WORD_ARG0_LO, arg0);
  atomicsStore(ctrl, WORD_ARG0_HI, arg0 < 0 ? -1 : 0);
  atomicsStore(ctrl, WORD_ARG1_LO, arg1);
  atomicsStore(ctrl, WORD_ARG1_HI, arg1 < 0 ? -1 : 0);
  atomicsStore(ctrl, WORD_FRAME_LEN, fds.length * 4);
  atomicsStore(ctrl, WORD_AUX_LEN, 0);
  atomicsStore(ctrl, WORD_CANCEL, 0);
  atomicsStore(ctrl, WORD_GUEST_FRAME_SEQ, 0);
  atomicsStore(ctrl, WORD_REQUEST_INCARNATION, inc);
}

/** ESRCH maps to SRCH: a source record that is gone means the spawning process is gone. */
function kernelError(errno: number, message: string): ProcessError {
  return new ProcessError(posixToWasiErrno(errno), message);
}
