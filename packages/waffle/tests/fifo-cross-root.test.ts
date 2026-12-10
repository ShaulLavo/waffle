import { expect, test } from "bun:test";
import { SUCCESS } from "../core/control/errno.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../core/rights.js";
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.js";
import { RelayLaneOp, openLane, type OpenResult } from "./fixtures/relay-lane-ops.js";
import {
  B_ROOT,
  B_ROOT_DIRECTORY,
  readEventually,
  TEST_CAP_MS,
  withRelayLanes,
  writeText,
} from "./fixtures/relay-lanes.js";

// A FIFO opened across roots: lane B, a process in a root of its own, makes the FIFO's pipe, which
// is charged to its root, and lane A, in another root, opens the same FIFO. The pipe outlives the
// root that made it, as Linux keeps a pipe inode while any holder lives: A keeps reading and
// writing after B's root retired, and A's last close refunds B's directory and collects the
// holder row B's root enrolled.
const READ = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
const WRITE = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE;
const NONBLOCK = { fdflags: FDFLAG_NONBLOCK };

test(
  "a foreign root keeps a FIFO after its creator root retires, and its last close refunds it",
  async () => {
    await withRelayLanes(
      async ({ a, b, mkfifo, createdFifos, unmapped, directories, registries, retireB }) => {
        expect(mkfifo("p")).toBe(SUCCESS);
        const theirReader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: READ,
          ...NONBLOCK,
        });
        const theirWriter = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "p",
          rights: WRITE,
        });
        expect([theirReader.errno, theirWriter.errno]).toEqual([SUCCESS, SUCCESS]);
        expect(createdFifos).toHaveLength(1);
        const holderRow = () => registries.get(B_ROOT)!.enrolledPids();
        expect(holderRow()).toContain(KERNEL_FIFO_HOLDER_PID);
        // Lane A opens both ends of the FIFO B's root made.
        const reader = openLane(a, "p", { rights: READ, ...NONBLOCK });
        const writer = openLane(a, "p", { rights: WRITE, ...NONBLOCK });
        expect([reader.errno, writer.errno]).toEqual([SUCCESS, SUCCESS]);
        expect(await b.run(RelayLaneOp.CLOSE, theirReader.fd)).toEqual({ errno: SUCCESS });
        expect(await b.run(RelayLaneOp.CLOSE, theirWriter.fd)).toEqual({ errno: SUCCESS });
        retireB();
        let refunded = false;
        const refund = directories.unmapped(B_ROOT_DIRECTORY).then((proven) => {
          refunded = true;
          return proven;
        });
        // A's ends still move bytes through the pipe B's retired root made.
        expect(writeText(a, writer.fd, "kept")).toBe(SUCCESS);
        expect(await readEventually(a, reader.fd)).toEqual({ errno: SUCCESS, text: "kept" });
        expect(refunded).toBe(false);
        expect(holderRow()).toContain(KERNEL_FIFO_HOLDER_PID);
        expect(a.call("fd_close", writer.fd)).toBe(SUCCESS);
        expect(await readEventually(a, reader.fd)).toEqual({ errno: SUCCESS, text: "" });
        expect(a.call("fd_close", reader.fd)).toBe(SUCCESS);
        // The last close anywhere releases the pipe once, collects the row and refunds B's root.
        expect(await refund).toBe(true);
        expect(unmapped).toHaveLength(1);
        expect(holderRow()).not.toContain(KERNEL_FIFO_HOLDER_PID);
        expect(createdFifos).toHaveLength(1);
      },
      { fifos: true, foreignRoot: true },
    );
  },
  TEST_CAP_MS,
);
