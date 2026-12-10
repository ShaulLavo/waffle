import { afterEach, expect, test } from "bun:test";
import { OpenAccess } from "../core/open-access.js";
import { NodeKinds } from "../core/node-kinds.js";
import { Errno, TmpfsBudget, TmpfsDriver, VfsEngine, VfsErrnoError } from "../vfs/index.js";
import type { VfsRootedFilesystem } from "../vfs/rooted.js";
import { ROOT_CALLER, type CallerContext, type OpenOptions } from "../vfs/types.js";

// FIFOs in the filesystem engine: mkfifo makes a FIFO inode, and only an open with the FIFO intent
// (the kernel's FIFO table) opens one; every other open is refused before it takes anything.
const enc = new TextEncoder();
const user: CallerContext = { contextKey: 10, uid: 1000, gid: 1000, groups: [], umask: 0o022 };
const roots: VfsRootedFilesystem[] = [];
afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await root.close();
});

async function tmpfsEngine() {
  const budget = new TmpfsBudget(1 << 20);
  const driver = new TmpfsDriver({ budget, rootMode: 0o777, uid: 0, gid: 0 });
  const engine = new VfsEngine({ tmpfsBudget: budget });
  await engine.mount({ at: "/", type: "tmpfs", driver });
  const root = await engine.openRoot("/");
  roots.push(root);
  return { engine, driver, root };
}

async function refusal(promise: Promise<unknown>): Promise<VfsErrnoError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(VfsErrnoError);
  return error as VfsErrnoError;
}

const mkfifo = (engine: VfsEngine, path: string, caller = user) =>
  engine.createFifoNode(enc.encode(path), caller, undefined, false, 0o666);

test("mkfifo makes a FIFO inode under the caller's umask", async () => {
  const { engine, driver } = await tmpfsEngine();
  const created = await mkfifo(engine, "/p");
  const inode = await driver.getattr(ROOT_CALLER, created.ino);
  expect(inode).toMatchObject({ kind: NodeKinds.FIFO, mode: 0o644, uid: 1000, gid: 1000 });
  expect((await refusal(mkfifo(engine, "/p"))).errno).toBe(Errno.EEXIST);
});

test("every open of a FIFO without the FIFO intent is refused by name and keeps no open reference", async () => {
  const { engine, driver, root } = await tmpfsEngine();
  const created = await mkfifo(engine, "/p");
  const refused: OpenOptions[] = [
    { access: OpenAccess.READ },
    { access: OpenAccess.WRITE },
    { access: OpenAccess.READWRITE },
    { access: OpenAccess.WRITE, create: true },
    { access: OpenAccess.WRITE, truncate: true },
  ];
  for (const options of refused) {
    const error = await refusal(engine.openPath("/p", options, user));
    expect(error.errno).toBe(Errno.ENOTSUP);
    expect(error.message).toBe("This open path cannot open a FIFO");
  }
  // O_CREAT|O_EXCL fails on the existing name and creates nothing.
  const exclusive = { access: OpenAccess.WRITE, create: true, exclusive: true } as const;
  expect((await refusal(engine.openPath("/p", exclusive, user))).errno).toBe(Errno.EEXIST);
  const page = await root.readdirPage("/");
  expect(Array.from(page.entries, (entry) => new TextDecoder().decode(entry.name))).toEqual(["p"]);
  // No refused open retained the inode, so removing its only name frees it.
  expect(await root.unlink("p")).toBe(true);
  expect((await refusal(driver.getattr(ROOT_CALLER, created.ino))).errno).toBe(Errno.ENOENT);
});

test("a read-only mount refuses FIFO creation after EEXIST, and the FIFO open guard sees no EROFS", async () => {
  const { engine, root } = await tmpfsEngine();
  await root.mkdir("src");
  await mkfifo(engine, "/src/p", ROOT_CALLER);
  await (await root.open("src/f", { access: OpenAccess.WRITE, create: true })).close();
  const source = await engine.openRoot("/src");
  roots.push(source);
  await engine.bindMount(source, "/ro", { readOnly: true, createMountPoint: true });
  expect((await refusal(mkfifo(engine, "/ro/q"))).errno).toBe(Errno.EROFS);
  expect((await refusal(mkfifo(engine, "/ro/p"))).errno).toBe(Errno.EEXIST);
  // As Linux's sb_permission: a read-only mount refuses writes to a file, not to a FIFO.
  const write = { access: OpenAccess.WRITE } as const;
  expect((await refusal(engine.openPath("/ro/f", write, ROOT_CALLER))).errno).toBe(Errno.EROFS);
  const fifo = await refusal(engine.openPath("/ro/p", write, ROOT_CALLER));
  expect(fifo.message).toBe("This open path cannot open a FIFO");
  const opened = await engine.openPath("/ro/p", { ...write, fifo: true }, ROOT_CALLER);
  expect(opened.fifo).toBe(true);
  await opened.close();
});

test("the FIFO intent opens the inode the kernel's FIFO node retains, and only a FIFO says so", async () => {
  const { engine, driver, root } = await tmpfsEngine();
  const created = await mkfifo(engine, "/p");
  const opened = await engine.openPath(
    "/p",
    { access: OpenAccess.WRITE, truncate: true, fifo: true },
    user,
  );
  expect(opened).toMatchObject({ fifo: true, inode: created.ino, access: OpenAccess.WRITE });
  const file = await engine.openPath(
    "/f",
    { access: OpenAccess.WRITE, create: true, fifo: true },
    user,
  );
  expect(file.fifo).toBe(false);
  await file.close();
  // The retained inode outlives its only name, as an open FIFO end does.
  expect(await root.unlink("p")).toBe(true);
  expect((await driver.getattr(ROOT_CALLER, created.ino)).kind).toBe(NodeKinds.FIFO);
  await opened.close();
});
