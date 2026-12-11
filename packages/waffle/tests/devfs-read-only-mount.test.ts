import { afterEach, expect, test } from "bun:test";
import { OpenAccess } from "../core/open-access.js";
import {
  DevfsDriver,
  Errno,
  TmpfsBudget,
  TmpfsDriver,
  VfsEngine,
  VfsErrnoError,
} from "../vfs/index.js";
import type { VfsRootedFilesystem } from "../vfs/rooted.js";
import type { CallerContext, OpenOptions } from "../vfs/types.js";

// Device opens through a read-only bind of devfs, in the filesystem kernel. As Linux's
// sb_permission, a read-only mount refuses writes to files, directories and links, never to a
// device: a write or O_TRUNC open of a device succeeds, and O_CREAT on an existing device node
// opens it without creating anything. Creating a missing name there still fails with EROFS.
const user: CallerContext = { contextKey: 10, uid: 1000, gid: 1000, groups: [], umask: 0o022 };
const roots: VfsRootedFilesystem[] = [];
afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await root.close();
});

async function readOnlyDevfs() {
  const budget = new TmpfsBudget(1 << 20);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const tmpfs = new TmpfsDriver({ budget, rootMode: 0o755, uid: 0, gid: 0 });
  await engine.mount({ at: "/", type: "tmpfs", driver: tmpfs });
  await engine.mount({
    at: "/dev",
    type: "devfs",
    driver: new DevfsDriver(),
    createMountPoint: true,
  });
  const dev = await engine.openRoot("/dev");
  roots.push(dev);
  await engine.bindMount(dev, "/rodev", { readOnly: true, createMountPoint: true });
  const rodev = await engine.openRoot("/rodev");
  roots.push(rodev);
  return { engine, rodev };
}

async function refusal(promise: Promise<unknown>): Promise<VfsErrnoError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(VfsErrnoError);
  return error as VfsErrnoError;
}

async function names(root: VfsRootedFilesystem): Promise<string[]> {
  const page = await root.readdirPage("/");
  return Array.from(page.entries, (entry) => new TextDecoder().decode(entry.name)).sort();
}

test("a read-only mount lets a device open for writing, truncating or O_CREAT, and creates nothing", async () => {
  const { engine, rodev } = await readOnlyDevfs();
  const before = await names(rodev);
  const opens: readonly [string, OpenOptions][] = [
    ["/rodev/null", { access: OpenAccess.WRITE }],
    ["/rodev/zero", { access: OpenAccess.READ, truncate: true }],
    ["/rodev/full", { access: OpenAccess.WRITE, truncate: true }],
    // A shell's `> /dev/full`.
    ["/rodev/full", { access: OpenAccess.WRITE, create: true, truncate: true }],
    ["/rodev/null", { access: OpenAccess.READWRITE, create: true }],
  ];
  for (const [path, options] of opens) {
    const file = await engine.openPath(path, options, user);
    await file.close();
  }
  expect(await names(rodev)).toEqual(before);
});

test("on a read-only devfs mount O_EXCL finds the device and a missing name is EROFS", async () => {
  const { engine, rodev } = await readOnlyDevfs();
  const before = await names(rodev);
  const exclusive = { access: OpenAccess.WRITE, create: true, exclusive: true } as const;
  expect((await refusal(engine.openPath("/rodev/null", exclusive, user))).errno).toBe(Errno.EEXIST);
  const create = { access: OpenAccess.WRITE, create: true } as const;
  expect((await refusal(engine.openPath("/rodev/missing", create, user))).errno).toBe(Errno.EROFS);
  expect(await names(rodev)).toEqual(before);
});
