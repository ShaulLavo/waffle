import { expect, test } from "bun:test";
import { EIO } from "../core/control/errno.js";
import { RIGHT_FD_READ } from "../core/rights.js";
import { SyntheticFile, syntheticFileText } from "../core/synthetic-files.js";
import { revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { RelayLaneOp } from "./fixtures/relay-lane-ops.js";
import {
  blockedWindow,
  openPath,
  TEST_CAP_MS,
  withRelayLanes,
  type ReadResult,
} from "./fixtures/relay-lanes.js";

// The page answers the kernel's requests until it disposes the kernel. Its shutdown ends parked
// waits first, and the page still serves relays then; the kernel's disposal ends every request
// still waiting for an answer, so a lane's relayed operation fails instead of waiting forever.

const HOSTS = `/etc/${SyntheticFile.HOSTS}`;
/** Generous: the kernel's disposal ends the read at once. */
const DISPOSAL_ANSWER_MS = 5_000;
const NEVER_ANSWERED = "never answered";

test(
  "a relayed read waiting for the page fails EIO when the page disposes the kernel",
  async () => {
    await withRelayLanes(async ({ sharedFs, identity, a, b, holdNotices }) => {
      // A's cursor post never reaches the page, so the page never answers the kernel's request.
      holdNotices();
      const fd = openPath(a, HOSTS, RIGHT_FD_READ);
      let answered = false;
      const reply = b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      expect(answered).toBe(false);
      const disposed = sharedFs.dispose();
      const errno = await Promise.race([
        reply.then((result) => result.errno),
        Bun.sleep(DISPOSAL_ANSWER_MS).then(() => NEVER_ANSWERED),
      ]);
      // A kernel that never ended the read never finishes disposing, and lane A's teardown on this
      // thread would wait for it forever: release A's lane so the test fails instead of hanging.
      if (errno === NEVER_ANSWERED) revokeVfsIdentity(identity);
      expect(errno).toBe(EIO);
      await disposed;
    });
  },
  TEST_CAP_MS,
);

test(
  "the page still answers a relayed read after its shutdown ends the kernel's parked waits",
  async () => {
    await withRelayLanes(async ({ sharedFs, a, b, holdNotices }) => {
      const text = syntheticFileText(SyntheticFile.HOSTS, a.fs.machineId)!;
      const { deliver } = holdNotices();
      const fd = openPath(a, HOSTS, RIGHT_FD_READ);
      let answered = false;
      const reply = b.run<ReadResult>(RelayLaneOp.READ, fd, { count: 4 }).finally(() => {
        answered = true;
      });
      await blockedWindow();
      sharedFs.beginShutdown();
      await blockedWindow();
      expect(answered).toBe(false);
      deliver();
      expect(await reply).toEqual({ errno: 0, text: text.slice(0, 4) });
    });
  },
  TEST_CAP_MS,
);
