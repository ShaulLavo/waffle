import { afterEach, expect, test } from "bun:test";
import { SharedFilesystem, type SharedFilesystemState } from "../browser/shared-fs.js";
import { Errno } from "../vfs/errno.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Every rejection nothing handled while the test runs. */
function unhandledRejections(): unknown[] {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  cleanups.push(() => process.off("unhandledRejection", record));
  return unhandled;
}

/** Let a rejection nothing handled be reported. */
const reported = () => Bun.sleep(1);

test("an async state observer that rejects leaves no unhandled rejection", async () => {
  const unhandled = unhandledRejections();
  const seen: SharedFilesystemState["status"][] = [];
  const filesystem = new SharedFilesystem({
    storage: "memory",
    onStateChange: async (state) => {
      seen.push(state.status);
      throw new Error(`observer of ${state.status}`);
    },
  });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  await filesystem.dispose();
  await reported();
  expect(seen).toEqual(["ready", "disposed"]);
  expect(unhandled).toEqual([]);
});

test("aborting a watch whose open failed leaves no unhandled rejection", async () => {
  const unhandled = unhandledRejections();
  const filesystem = new SharedFilesystem({ storage: "memory" });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  const root = await filesystem.root("/");
  await root.close();
  const controller = new AbortController();
  const watch = root.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  // The failed open is the read's to report.
  expect(await watch.next().catch((error: unknown) => error)).toMatchObject({
    errno: Errno.EBADF,
  });
  controller.abort();
  await reported();
  expect(await watch.return?.()).toEqual({ done: true, value: undefined });
  expect(await watch.next()).toEqual({ done: true, value: undefined });
  expect(unhandled).toEqual([]);
});

test("aborting or returning an unopened watch never opens one and leaves no unhandled rejection", async () => {
  const unhandled = unhandledRejections();
  const filesystem = new SharedFilesystem({ storage: "memory" });
  cleanups.push(() => filesystem.dispose());
  await filesystem.ready();
  const openRoot = await filesystem.root("/");
  cleanups.push(() => openRoot.close());
  const returned = openRoot.watch()[Symbol.asyncIterator]();
  expect(await returned.return?.()).toEqual({ done: true, value: undefined });
  expect(await returned.next()).toEqual({ done: true, value: undefined });
  const closedRoot = await filesystem.root("/");
  await closedRoot.close();
  const controller = new AbortController();
  const aborted = closedRoot.watch({ signal: controller.signal })[Symbol.asyncIterator]();
  controller.abort();
  await reported();
  expect(await aborted.next()).toEqual({ done: true, value: undefined });
  expect(unhandled).toEqual([]);
});
