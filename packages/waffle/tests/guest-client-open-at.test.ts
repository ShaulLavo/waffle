import { afterEach, expect, test } from "bun:test";
import type { CallerContext } from "../vfs/types.js";
import { inProcessKernel } from "./helpers/in-process-kernel.js";

const caller: CallerContext = { contextKey: 10, uid: 1000, gid: 1000, groups: [], umask: 0o022 };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("openAt honors only its declared options, not extra fields of a reused options object", async () => {
  const client = (await inProcessKernel(caller, cleanups)).lane(caller.contextKey!);
  const root = await client.open("/", { access: "read", directory: true });
  const existing = await client.open("/note", { access: "write", create: true });
  await client.closeFd(existing);

  // An options object written for `open` also carries `exclusive`, which `openAt` has no field for.
  const reused = { access: "read" as const, create: true, exclusive: true };
  const fd = await client.openAt(root, "note", reused);
  expect(fd).toBeGreaterThanOrEqual(0);
  await client.closeFd(fd);
  await client.closeFd(root);
});
