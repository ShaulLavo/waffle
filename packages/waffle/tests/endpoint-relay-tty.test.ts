import { expect, test } from "bun:test";
import { EINTR, ENOTSUP } from "../core/control/errno.js";
import { Signal } from "../proc/types.js";
import { TtyIoctl } from "../proc/tty/table.js";
import {
  ioctlLane,
  RelayLaneOp,
  type FdstatResult,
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
  "a signal interrupts lane B's blocked terminal read, and the endpoint stays usable",
  async () => {
    await withTtyLanes(async ({ a, b, openPty, owner, signal, takeSignal }) => {
      const { master, slave } = openPty();
      let answered = false;
      const reading = b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      expect(answered).toBe(false);
      await signal(Signal.SIGUSR1);
      expect(await reading).toEqual({ errno: EINTR, text: "" });
      expect(takeSignal()).toBe(Signal.SIGUSR1);
      expect(writeText(a, master, "after\n")).toBe(0);
      expect(await b.run<ReadResult>(RelayLaneOp.READ, slave, { count: 32 })).toEqual({
        errno: 0,
        text: "after\n",
      });
      expect(owner.faults).toEqual([]);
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
