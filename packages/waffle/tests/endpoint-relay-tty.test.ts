import { expect, test } from "bun:test";
import { ENOTSUP, ESRCH } from "../core/control/errno.js";
import { Signal } from "../proc/types.js";
import { TtyIoctl } from "../proc/tty/table.js";
import {
  filestatLane,
  ioctlLane,
  RelayLaneOp,
  type FdstatResult,
  type FilestatResult,
  type IoctlResult,
  type PollResult,
  type ProcessAttempt,
} from "./fixtures/relay-lane-ops.js";
import {
  blockedWindow,
  readText,
  TEST_CAP_MS,
  writeText,
  type ReadResult,
  type WriteResult,
} from "./fixtures/relay-lanes.js";
import { withTtyLanes } from "./fixtures/tty-lanes.js";

// Lane A opens a pty, so the process's epoch holds both ends, and lane B, a thread in another
// realm, reaches each end through its own image's owner request area.

const FILETYPE_CHARACTER_DEVICE = 2;
const EVENTTYPE_FD_READ = 1;
/** `c_lflag` in the termios bytes, and its `ECHO` bit. */
const TERMIOS_LFLAG = 12;
const LFLAG_ECHO = 0x8;
/** Exec and spawn carry every descriptor, so they take no descriptor argument. */
const NO_FD = -1;
const STDIO = [0, 1, 2];
const PROCESS_OPS = [RelayLaneOp.EXEC, RelayLaneOp.SPAWN];
const ROWS = 40;
const COLUMNS = 100;
/** How long a lane gets to acknowledge a stop, and how often the test looks. */
const ACK_CAP_MS = 10_000;
const ACK_POLL_MS = 5;

/** Settles once `word` holds a non-zero value: the lane acknowledged a stop in it. */
async function acknowledged(word: Int32Array): Promise<void> {
  const deadline = performance.now() + ACK_CAP_MS;
  while (Atomics.load(word, 0) === 0) {
    if (performance.now() >= deadline) throw new Error("the lane did not acknowledge the stop");
    await Bun.sleep(ACK_POLL_MS);
  }
}

function winsize(rows: number, columns: number): Uint8Array {
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, rows, true);
  view.setUint16(2, columns, true);
  return bytes;
}

test(
  "lane B reads, writes, polls and controls a terminal lane A opened",
  async () => {
    await withTtyLanes(async ({ a, b, openPty, owner }) => {
      const { master, slave } = openPty();
      // isatty
      expect(await b.run<FdstatResult>(RelayLaneOp.FDSTAT, slave)).toEqual({
        errno: 0,
        filetype: FILETYPE_CHARACTER_DEVICE,
      });
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, slave, { text: "out\n" })).toEqual({
        errno: 0,
        written: 4,
      });
      expect(readText(a, master, 32)).toEqual({ errno: 0, text: "out\r\n" });
      expect(writeText(a, master, "in\n")).toBe(0);
      expect(await b.run<PollResult>(RelayLaneOp.POLL, slave)).toEqual({
        errno: 0,
        events: [EVENTTYPE_FD_READ],
      });
      expect(await b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 })).toEqual({
        errno: 0,
        text: "in\n",
      });

      // Termios B sets is the terminal's, as lane A reads it.
      const got = await b.run<IoctlResult>(RelayLaneOp.IOCTL, slave, { request: TtyIoctl.TCGETS });
      expect(got.result).toBe(0);
      const termios = got.output.slice();
      const view = new DataView(termios.buffer);
      view.setUint32(TERMIOS_LFLAG, view.getUint32(TERMIOS_LFLAG, true) & ~LFLAG_ECHO, true);
      const set = { request: TtyIoctl.TCSETS, payload: termios };
      expect((await b.run<IoctlResult>(RelayLaneOp.IOCTL, slave, set)).result).toBe(0);
      expect(ioctlLane(a, a.wasi.descriptors, slave, TtyIoctl.TCGETS).output).toEqual(termios);

      // So is the window size.
      const size = { request: TtyIoctl.TIOCSWINSZ, payload: winsize(ROWS, COLUMNS) };
      expect((await b.run<IoctlResult>(RelayLaneOp.IOCTL, master, size)).result).toBe(0);
      expect(ioctlLane(a, a.wasi.descriptors, slave, TtyIoctl.TIOCGWINSZ).output).toEqual(
        winsize(ROWS, COLUMNS),
      );
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a fatal signal ends lane B's blocked terminal read",
  async () => {
    // Lane B runs a thread other than the process's main one, which takes no catchable signal:
    // only process-wide work, such as a fatal signal, reaches its blocked read.
    await withTtyLanes(async ({ b, openPty, owner, signal, endEpoch, sharedFs, identity }) => {
      const { slave } = openPty();
      let answered = false;
      const reading = b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      expect(answered).toBe(false);
      await signal(Signal.SIGTERM);
      expect(await reading).toEqual({ errno: ESRCH, text: "" });
      expect(owner.faults).toEqual([]);
      await endEpoch();
      await sharedFs.reapProcess(identity);
    });
  },
  TEST_CAP_MS,
);

test(
  "a caught signal leaves lane B's blocked terminal read waiting, for the main thread to take",
  async () => {
    await withTtyLanes(async ({ a, b, openPty, owner, signalCaught, takeSignal }) => {
      const { master, slave } = openPty();
      let answered = false;
      const reading = b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      expect(answered).toBe(false);
      // Lane B's thread takes no catchable signal: its read keeps waiting, and the signal stays
      // pending for the main thread.
      await signalCaught(Signal.SIGUSR1);
      await blockedWindow();
      expect(answered).toBe(false);
      expect(writeText(a, master, "after\n")).toBe(0);
      expect(await reading).toEqual({ errno: 0, text: "after\n" });
      expect(takeSignal()).toBe(Signal.SIGUSR1);
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a stop parks lane B's blocked terminal read, acknowledged in B's own word, until SIGCONT",
  async () => {
    await withTtyLanes(async ({ a, b, openPty, owner, signal, stopAcks }) => {
      const { master, slave } = openPty();
      let answered = false;
      const reading = b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      // B withdraws its read and parks; its acknowledgement is its own, not the process's.
      await signal(Signal.SIGSTOP);
      await acknowledged(stopAcks.thread);
      expect(Atomics.load(stopAcks.main, 0)).toBe(0);
      await blockedWindow();
      expect(answered).toBe(false);
      // Continue clears the acknowledgement, and B reads again.
      await signal(Signal.SIGCONT);
      await blockedWindow();
      expect(answered).toBe(false);
      expect(Atomics.load(stopAcks.thread, 0)).toBe(0);
      expect(writeText(a, master, "resumed\n")).toBe(0);
      expect(await reading).toEqual({ errno: 0, text: "resumed\n" });
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a handled SIGCONT wakes lane B's blocked terminal read without interrupting it",
  async () => {
    await withTtyLanes(async ({ a, b, openPty, owner, signalCaught, takeSignal }) => {
      const { master, slave } = openPty();
      let answered = false;
      const reading = b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      // Continue is process-wide, so it wakes B's wait; its handler belongs to the main thread,
      // so B waits again instead of failing with EINTR.
      await signalCaught(Signal.SIGCONT);
      await blockedWindow();
      expect(answered).toBe(false);
      expect(writeText(a, master, "resumed\n")).toBe(0);
      expect(await reading).toEqual({ errno: 0, text: "resumed\n" });
      expect(takeSignal()).toBe(Signal.SIGCONT);
      expect(owner.faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a terminal lane A opened through /dev/tty keeps that identity in lane B's fstat",
  async () => {
    await withTtyLanes(async ({ a, b, openCtty }) => {
      const ctty = openCtty();
      const own = filestatLane(a, ctty);
      expect(own.errno).toBe(0);
      // Programs tell their controlling terminal by comparing it with `/dev/tty`'s identity.
      expect(await b.run<FilestatResult>(RelayLaneOp.FILESTAT, ctty)).toEqual(own);
    });
  },
  TEST_CAP_MS,
);

test(
  "exec and spawn from lane B refuse a relayed terminal with ENOTSUP",
  async () => {
    await withTtyLanes(async ({ b, openPty }) => {
      // The process's stdio is a host stream another realm serves, which exec and spawn refuse
      // too. Closing it leaves the terminal as the only endpoint they could refuse.
      for (const fd of STDIO) {
        expect(await b.run<{ errno: number }>(RelayLaneOp.CLOSE, fd)).toEqual({ errno: 0 });
      }
      for (const op of PROCESS_OPS) {
        expect(await b.run<ProcessAttempt>(op, NO_FD)).toMatchObject({ errno: 0 });
      }
      const { slave } = openPty();
      expect(await b.run<FdstatResult>(RelayLaneOp.FDSTAT, slave)).toMatchObject({ errno: 0 });
      for (const op of PROCESS_OPS) {
        expect(await b.run<ProcessAttempt>(op, slave)).toEqual({ errno: ENOTSUP, posted: 0 });
      }
    });
  },
  TEST_CAP_MS,
);
