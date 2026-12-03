import { describe, expect, test } from "bun:test";
import { createRuntime } from "../index.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import { PublicRootedHandle } from "../vfs/public/handles.js";
import type { VfsRootedFilesystem } from "../vfs/rooted.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import type { FilesystemDriver, WatchBatch } from "../vfs/types.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function errnoOf(promise: Promise<unknown>): Promise<ErrnoCode | "resolved"> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno;
    throw error;
  }
}

function tmpfs(): TmpfsDriver {
  return new TmpfsDriver({ budget: new TmpfsBudget(8 * 1024 * 1024), rootMode: 0o755 });
}

const drivers: readonly (readonly [string, () => Promise<FilesystemDriver>])[] = [
  ["tmpfs", async () => tmpfs()],
  [
    "diskfs",
    () =>
      DiskfsDriver.open(new FaultingMemoryDisk(), {
        formatIfEmpty: true,
      }) as Promise<FilesystemDriver>,
  ],
];

async function engineWith(driver: FilesystemDriver): Promise<VfsEngine> {
  const vfs = new VfsEngine();
  await vfs.mount({ at: "/", driver });
  return vfs;
}

async function writeText(root: VfsRootedFilesystem, path: string, text: string): Promise<void> {
  const file = await root.open(path, { access: "write", create: true, truncate: true });
  await file.write(enc.encode(text));
  await file.close();
}

async function readText(root: VfsRootedFilesystem, path: string): Promise<string> {
  return dec.decode((await root.readFile(path)).bytes);
}

async function names(root: VfsRootedFilesystem, path: string): Promise<string[]> {
  const out: string[] = [];
  for await (const page of root.readdir(path)) {
    for (const entry of page) out.push(dec.decode(entry.name));
  }
  return out.sort();
}

/** `/outside` holds files the rooted `/proj` must never reach; `/proj/tree` is full of links. */
async function seedLinkedTree(vfs: VfsEngine): Promise<VfsRootedFilesystem> {
  const top = await vfs.openRoot("/");
  await top.mkdir("/outside/dir", { recursive: true });
  await writeText(top, "/outside/secret.txt", "secret");
  await writeText(top, "/outside/dir/inner.txt", "inner");
  await top.mkdir("/proj/tree/deep/deeper", { recursive: true });
  await writeText(top, "/proj/keep.txt", "keep");
  await writeText(top, "/proj/tree/a.txt", "a");
  await writeText(top, "/proj/tree/deep/deeper/b.txt", "b");
  // Links out of the root (absolute, relative escape, to a directory with contents), to an
  // ancestor, to the root itself, and to a sibling of the tree.
  await top.symlink("/outside", "/proj/tree/abs-out");
  await top.symlink("../../outside/dir", "/proj/tree/rel-out");
  await top.symlink("..", "/proj/tree/parent");
  await top.symlink("../..", "/proj/tree/deep/grandparent");
  await top.symlink("/", "/proj/tree/deep/deeper/root");
  await top.symlink("../keep.txt", "/proj/tree/deep/keep-link");
  await top.close();
  return vfs.openRoot("/proj");
}

describe.each(drivers)("recursive unlink never follows links (%s)", (_name, makeDriver) => {
  test("removes a tree with links out of the root and to ancestors, and only the links", async () => {
    const vfs = await engineWith(await makeDriver());
    const proj = await seedLinkedTree(vfs);

    expect(await proj.unlink("tree", { recursive: true })).toBe(true);

    expect(await names(proj, ".")).toEqual(["keep.txt"]);
    expect(await readText(proj, "keep.txt")).toBe("keep");
    const top = await vfs.openRoot("/");
    expect(await names(top, "/outside")).toEqual(["dir", "secret.txt"]);
    expect(await readText(top, "/outside/secret.txt")).toBe("secret");
    expect(await readText(top, "/outside/dir/inner.txt")).toBe("inner");
    expect(await names(top, "/")).toEqual(["outside", "proj"]);
  });

  test("removes a symlink to a directory without touching the directory", async () => {
    const vfs = await engineWith(await makeDriver());
    const proj = await seedLinkedTree(vfs);

    expect(await proj.unlink("tree/rel-out", { recursive: true })).toBe(true);
    expect(await proj.unlink("tree/parent", { recursive: true })).toBe(true);

    expect(await names(proj, "tree")).toEqual(["a.txt", "abs-out", "deep"]);
    expect(await readText(await vfs.openRoot("/"), "/outside/dir/inner.txt")).toBe("inner");
  });

  test("a missing entry returns false; bad requests fail with their errno", async () => {
    const vfs = await engineWith(await makeDriver());
    const proj = await seedLinkedTree(vfs);
    const version = (await proj.stat("keep.txt")).version;

    expect(await proj.unlink("missing", { recursive: true })).toBe(false);
    expect(await errnoOf(proj.unlink("keep.txt/", { recursive: true }))).toBe(Errno.ENOTDIR);
    expect(await errnoOf(proj.unlink("tree/parent/", { recursive: true }))).toBe(Errno.ENOTDIR);
    expect(await errnoOf(proj.unlink(".", { recursive: true }))).toBe(Errno.EINVAL);
    const both = { recursive: true, ifVersion: version } as unknown as { recursive: true };
    expect(await errnoOf(proj.unlink("keep.txt", both))).toBe(Errno.EINVAL);
    expect(await readText(proj, "keep.txt")).toBe("keep");
  });

  test("emits one remove per entry, children before their directory", async () => {
    const vfs = await engineWith(await makeDriver());
    const proj = await seedLinkedTree(vfs);
    const watch = proj.watch({ recursive: true })[Symbol.asyncIterator]();

    await proj.unlink("tree/deep", { recursive: true });

    const removed: string[] = [];
    while (removed.length < 6) {
      const batch: IteratorResult<WatchBatch> = await watch.next();
      if (batch.done) break;
      if (batch.value.kind !== "changes") continue;
      for (const change of batch.value.changes) removed.push(dec.decode(change.path));
    }
    await watch.return?.();
    expect(removed.toSorted()).toEqual(
      [
        "tree/deep",
        "tree/deep/deeper",
        "tree/deep/deeper/b.txt",
        "tree/deep/deeper/root",
        "tree/deep/grandparent",
        "tree/deep/keep-link",
      ].toSorted(),
    );
    expect(removed.at(-1)).toBe("tree/deep");
  });
});

describe.each(drivers)("recursive unlink refuses mounts (%s)", (_name, makeDriver) => {
  test("a tree with a mount anywhere inside returns EBUSY and removes nothing", async () => {
    const vfs = await engineWith(await makeDriver());
    const proj = await seedLinkedTree(vfs);
    await vfs.mount({ at: "/proj/tree/deep/mnt", driver: tmpfs(), createMountPoint: true });

    expect(await errnoOf(proj.unlink("tree", { recursive: true }))).toBe(Errno.EBUSY);
    expect(await errnoOf(proj.unlink("tree/deep/mnt", { recursive: true }))).toBe(Errno.EBUSY);

    expect(await names(proj, "tree")).toEqual(["a.txt", "abs-out", "deep", "parent", "rel-out"]);
    expect(await names(proj, "tree/deep")).toEqual(["deeper", "grandparent", "keep-link", "mnt"]);
  });

  test("a read-only root returns EROFS", async () => {
    const vfs = await engineWith(await makeDriver());
    await seedLinkedTree(vfs);
    const source = await vfs.openRoot("/proj");
    await vfs.bindMount(source, "/ro", { readOnly: true, createMountPoint: true });
    const ro = await vfs.openRoot("/ro");

    expect(await errnoOf(ro.unlink("tree", { recursive: true }))).toBe(Errno.EROFS);
  });
});

describe.each(drivers)("a root with symlinks: reject (%s)", (_name, makeDriver) => {
  async function seed(): Promise<{ vfs: VfsEngine; strict: VfsRootedFilesystem }> {
    const vfs = await engineWith(await makeDriver());
    const top = await vfs.openRoot("/");
    await top.mkdir("/proj/sub/nested", { recursive: true });
    await writeText(top, "/proj/sub/f.txt", "f");
    await top.symlink("sub", "/proj/dir-link");
    await top.symlink("sub/f.txt", "/proj/file-link");
    await top.symlink("/sub/f.txt", "/proj/abs-link");
    await top.symlink("..", "/proj/sub/nested/up");
    await top.symlink("proj", "/proj-link");
    await top.close();
    return { vfs, strict: await vfs.openRoot("/proj", { symlinks: "reject" }) };
  }

  test("refuses open, stat, readdir and rename through a link at any position", async () => {
    const { strict } = await seed();
    // A final link, an absolute final link, a link as the first component, and one in the middle.
    for (const path of ["file-link", "abs-link", "dir-link/f.txt", "sub/nested/up/f.txt"]) {
      expect(await errnoOf(strict.open(path, { access: "read" }))).toBe(Errno.ELOOP);
      expect(await errnoOf(strict.stat(path))).toBe(Errno.ELOOP);
      expect(await errnoOf(strict.readFile(path))).toBe(Errno.ELOOP);
    }
    expect(await errnoOf(strict.rename("dir-link/f.txt", "moved"))).toBe(Errno.ELOOP);
    expect(await errnoOf(strict.rename("sub/nested/up/f.txt", "moved"))).toBe(Errno.ELOOP);
    expect(await errnoOf(strict.readdirPage("dir-link"))).toBe(Errno.ELOOP);
    expect(await errnoOf(strict.readdirPage("sub/nested/up"))).toBe(Errno.ELOOP);
    expect(await errnoOf(names(strict, "dir-link"))).toBe(Errno.ELOOP);
    expect(await errnoOf(strict.rename("sub/f.txt", "dir-link/g.txt"))).toBe(Errno.ELOOP);
    expect(await errnoOf(strict.rename("sub/f.txt", "sub/nested/up/g.txt"))).toBe(Errno.ELOOP);
    expect(await errnoOf(strict.open("dir-link/new.txt", { access: "write", create: true }))).toBe(
      Errno.ELOOP,
    );
    expect(await errnoOf(strict.mkdir("dir-link/x/y", { recursive: true }))).toBe(Errno.ELOOP);
    expect(await errnoOf(strict.unlink("dir-link/f.txt"))).toBe(Errno.ELOOP);
    expect(await readText(strict, "sub/f.txt")).toBe("f");
  });

  test("still acts on a final link itself", async () => {
    const { strict } = await seed();
    expect((await strict.stat("file-link", { follow: false })).kind).toBe("symlink");
    expect(dec.decode(await strict.readlink("file-link"))).toBe("sub/f.txt");
    await strict.rename("file-link", "renamed-link");
    expect(await strict.unlink("renamed-link")).toBe(true);
    expect(await strict.unlink("dir-link", { recursive: true })).toBe(true);
    expect(await names(strict, ".")).toEqual(["abs-link", "sub"]);
    expect(await names(strict, "sub")).toEqual(["f.txt", "nested"]);
  });

  test("refuses a root path through a link and a publish that follows a final link", async () => {
    const { vfs, strict } = await seed();
    expect(await errnoOf(vfs.openRoot("/proj-link", { symlinks: "reject" }))).toBe(Errno.ELOOP);
    expect(await errnoOf(vfs.openRoot("/proj-link/sub", { symlinks: "reject" }))).toBe(Errno.ELOOP);

    const driver = vfs.getDriverForMount(strict.mountId)!;
    const handle = new PublicRootedHandle(Symbol("test"), vfs, strict, driver, new Map());
    const stage = await handle.stageFile();
    await stage.write(enc.encode("new"));
    await stage.finish();
    const publish = handle.replaceFile("file-link", stage, {
      operation: "op-1",
      durability: "visible",
      followFinalSymlink: true,
    });
    expect(await errnoOf(publish)).toBe(Errno.ELOOP);
    expect(await readText(strict, "sub/f.txt")).toBe("f");
  });

  test("a default root still follows the same links", async () => {
    const { vfs } = await seed();
    const loose = await vfs.openRoot("/proj");
    expect(await readText(loose, "file-link")).toBe("f");
    expect(await readText(loose, "dir-link/f.txt")).toBe("f");
    expect(await names(loose, "dir-link")).toEqual(["f.txt", "nested"]);
  });
});

test("the options reach the kernel Worker through runtime.filesystem.root", async () => {
  const Kernel = kernelWorkerClass();
  const fake = new Kernel();
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: () => fake as unknown as Worker },
  });
  try {
    const top = await runtime.filesystem.root("/");
    await top.mkdir("proj/tree/sub", { recursive: true });
    await top.mkdir("outside");
    await top.symlink("/outside", "proj/tree/sub/out");
    await top.symlink("tree", "proj/link");
    const strict = await runtime.filesystem.root("/proj", { symlinks: "reject" });
    expect(await errnoOf(strict.stat("link/sub"))).toBe(Errno.ELOOP);
    expect(await strict.unlink("tree", { recursive: true })).toBe(true);
    expect((await top.stat("outside")).kind).toBe("directory");
    expect(await errnoOf(top.stat("proj/tree"))).toBe(Errno.ENOENT);
  } finally {
    await runtime.dispose();
  }
});
