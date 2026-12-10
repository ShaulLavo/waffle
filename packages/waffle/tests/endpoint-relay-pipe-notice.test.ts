import { expect, test } from "bun:test";
import { ENOTSUP } from "../core/control/errno.js";
import { RelayLaneOp } from "./fixtures/relay-lane-ops.js";
import {
  blockedWindow,
  eventually,
  readText,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  writeText,
  type WriteResult,
} from "./fixtures/relay-lanes.js";

// A pipe A creates in its Worker reaches the page as a notice on A's image's attachment port, while
// A hands the kernel the ring of each end it installs on its kernel lane. The kernel's map of the
// pipe can therefore arrive before the notice does.

test(
  "B's first transfer on a pipe whose notice is still in flight waits for it, then succeeds",
  async () => {
    await withRelayLanes(async ({ a, b, pipe, holdNotices, mapped, pipeInstallers, identity }) => {
      const { deliver } = holdNotices();
      const { read, write, controller } = pipe();
      let answered = false;
      const reply = b.run<WriteResult>(RelayLaneOp.WRITE, write, { text: "first" }).finally(() => {
        answered = true;
      });
      await eventually(() => mapped.includes(controller.sharedHandle().id), true);
      await blockedWindow();
      expect(answered).toBe(false);
      deliver();
      expect(await reply).toEqual({ errno: 0, written: 5 });
      expect(readText(a, read, 16)).toEqual({ errno: 0, text: "first" });
      // The request names the context that installed the end: A's process.
      expect(pipeInstallers).toEqual([identity.contextKey]);
    });
  },
  TEST_CAP_MS,
);

test(
  "B's last close of an end whose pipe's notice is in flight releases it once the notice arrives",
  async () => {
    await withRelayLanes(async ({ sharedFs, a, b, pipe, holdNotices, mapped, faults }) => {
      const { deliver } = holdNotices();
      const { read, write, controller } = pipe();
      // B never held the write end's ring, so the kernel maps the pipe to release A's reference.
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, write)).errno).toBe(0);
      await eventually(() => mapped.includes(controller.sharedHandle().id), true);
      await blockedWindow();
      expect(tryReadA(a, read)).not.toBe(0);
      deliver();
      await eventually(() => tryReadA(a, read), 0);
      await eventually(() => sharedFs.kernelPipeCount, 0);
      expect(faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a pipe whose notice can no longer arrive is answered at once, and a waiting map ends with it",
  async () => {
    await withRelayLanes(async ({ a, b, pipe, holdNotices, mapped, faults }) => {
      // A's image stopped with the notices undelivered, and its join released without them.
      const lost = holdNotices();
      const unknown = pipe();
      lost.lose();
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, unknown.write, { text: "x" })).toEqual({
        errno: ENOTSUP,
        written: 0,
      });
      expect(mapped).toEqual([unknown.controller.sharedHandle().id]);

      // A map already waiting when the notice is lost ends with it.
      const losing = holdNotices();
      const waiting = pipe();
      let answered = false;
      const reply = b
        .run<WriteResult>(RelayLaneOp.WRITE, waiting.write, { text: "y" })
        .finally(() => {
          answered = true;
        });
      await eventually(() => mapped.includes(waiting.controller.sharedHandle().id), true);
      await blockedWindow();
      expect(answered).toBe(false);
      losing.lose();
      expect((await reply).errno).toBe(ENOTSUP);
      expect(writeText(a, waiting.write, "local")).toBe(0);
      expect(faults).toEqual([]);
    });
  },
  TEST_CAP_MS,
);

test(
  "a pipe the kernel lets go of while its map waits for the notice is not left mapped",
  async () => {
    await withRelayLanes(async ({ sharedFs, b, pipe, holdNotices, mapped, unmapped, identity }) => {
      const { deliver } = holdNotices();
      const { write, controller } = pipe();
      const id = controller.sharedHandle().id;
      const reply = b.run<WriteResult>(RelayLaneOp.WRITE, write, { text: "gone" });
      await eventually(() => mapped.includes(id), true);
      // The process exits with the map still waiting: the kernel lets the pipe go at once.
      const exited = sharedFs.reapProcess(identity);
      await blockedWindow();
      deliver();
      await reply;
      await exited;
      await eventually(() => unmapped.includes(id), true);
      expect(sharedFs.kernelPipeCount).toBe(0);
    });
  },
  TEST_CAP_MS,
);

test(
  "a map that waits past the kernel's stop lets the pipe go",
  async () => {
    await withRelayLanes(async ({ sharedFs, b, pipe, holdNotices, mapped, unmapped }) => {
      const { deliver } = holdNotices();
      const { write, controller } = pipe();
      const id = controller.sharedHandle().id;
      // A retirement's map is the kernel's own request, which the kernel's stop does not wait for.
      expect((await b.run<{ errno: number }>(RelayLaneOp.CLOSE, write)).errno).toBe(0);
      await eventually(() => mapped.includes(id), true);
      await sharedFs.dispose();
      deliver();
      await eventually(() => unmapped.includes(id), true);
      expect(sharedFs.kernelPipeCount).toBe(0);
    });
  },
  TEST_CAP_MS,
);
