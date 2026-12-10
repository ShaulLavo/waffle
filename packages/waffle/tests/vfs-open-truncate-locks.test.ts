import { expect, test } from "bun:test";
import { reopenOpenFile } from "../vfs/engine-wasi-ops.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import type { CallerContext } from "../vfs/types.js";

// An O_TRUNC open whose truncation fails never becomes a descriptor, so, as on Linux, it must not
// release the record locks its process holds on the file. A sealed inode passes the open's checks
// and then refuses the truncation with EPERM.
const processA: CallerContext = { contextKey: 101, uid: 0, gid: 0, umask: 0o022 };
const processB: CallerContext = { contextKey: 202, uid: 0, gid: 0, umask: 0o022 };

async function errnoOf(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (!isVfsErrnoError(error)) throw error;
    return error.errno;
  }
}

async function sealedFileLockedByA() {
  const driver = new TmpfsDriver({ rootMode: 0o755 });
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  const rootA = await engine.openRoot("/", {}, processA);
  const rootB = await engine.openRoot("/", {}, processB);
  const held = await rootA.open("held", { access: "readwrite", create: true });
  await held.write(new Uint8Array(64));
  await held.lock({ style: "posix", type: "exclusive", start: 0n, length: 32n });
  driver.sealInode((await held.stat()).ino);
  const other = await rootB.open("held", { access: "readwrite" });
  const bLocks = () =>
    errnoOf(other.lock({ style: "posix", type: "exclusive", start: 0n, length: 32n }));
  expect(await bLocks()).toBe(Errno.EAGAIN);
  return { engine, rootA, held, bLocks };
}

test("an O_TRUNC open by name that fails to truncate keeps the caller's POSIX locks", async () => {
  const { rootA, bLocks } = await sealedFileLockedByA();
  expect(await errnoOf(rootA.open("held", { access: "write", truncate: true }))).toBe(Errno.EPERM);
  expect(await bLocks()).toBe(Errno.EAGAIN);
});

test("an O_TRUNC reopen of a descriptor that fails to truncate keeps the caller's POSIX locks", async () => {
  const { engine, held, bLocks } = await sealedFileLockedByA();
  const reopen = reopenOpenFile(engine, held, { access: "write", truncate: true }, processA);
  expect(await errnoOf(reopen)).toBe(Errno.EPERM);
  expect(await bLocks()).toBe(Errno.EAGAIN);
});
