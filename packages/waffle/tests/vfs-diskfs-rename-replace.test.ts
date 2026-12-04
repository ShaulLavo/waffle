import { describe, expect, test } from "bun:test";
import {
  BLOCK_SIZE,
  Errno,
  ROOT_CALLER,
  TmpfsDriver,
  VfsEngine,
  VfsErrnoError,
  type FilesystemDriver,
} from "../vfs/index.js";
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js";
import { encodeDirEntryKey } from "../vfs/diskfs/keys.js";
import { lookupPath } from "../vfs/worker/path-metadata.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

type Root = Awaited<ReturnType<VfsEngine["openRoot"]>>;
type OpenFile = Awaited<ReturnType<Root["open"]>>;

const ROUNDS = 40;
const READERS = 4;
const HANG_CAP_MS = 60_000;

/** Distinct contents of distinct sizes, so a torn or mixed read can never match a valid one. */
function payload(round: number): string {
  const fill = String.fromCharCode(97 + (round % 26));
  return `generation-${round}:`.padEnd(64 + (round % 7) * 1024, fill);
}

async function mountEngine(driver: FilesystemDriver): Promise<VfsEngine> {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver });
  return engine;
}

async function mountRoot(driver: FilesystemDriver): Promise<Root> {
  return (await mountEngine(driver)).openRoot("/");
}

function openDiskfs(disk = new FaultingMemoryDisk()): Promise<DiskfsDriver> {
  return DiskfsDriver.open(disk, { autoGc: false, formatIfEmpty: true });
}

async function writeBytes(root: Root, path: string, bytes: Uint8Array): Promise<void> {
  const fd = await root.open(path, { access: "write", create: true, truncate: true });
  await fd.write(bytes);
  await fd.close();
}

async function readAll(fd: OpenFile): Promise<Uint8Array> {
  const size = Number((await fd.stat()).size);
  const into = new Uint8Array(size);
  let filled = 0;
  while (filled < size) {
    const n = await fd.read(into.subarray(filled), { offset: BigInt(filled) });
    if (n === 0) break;
    filled += n;
  }
  return into.subarray(0, filled);
}

async function readThroughFd(root: Root, path: string): Promise<string> {
  const fd = await root.open(path, { access: "read" });
  try {
    return dec.decode(await readAll(fd));
  } finally {
    await fd.close();
  }
}

function errorLabel(err: unknown): string {
  if (err instanceof VfsErrnoError) return `errno ${err.errno}: ${err.message}`;
  return String(err);
}

/** One read pass; records its failures and reports whether it completed. */
async function readOnce(
  read: () => Promise<readonly string[]>,
  failures: string[],
): Promise<boolean> {
  try {
    failures.push(...(await read()));
    return true;
  } catch (err) {
    failures.push(errorLabel(err));
    return false;
  }
}

/** Run `readers` until `writer` finishes; return every reader failure. */
async function race(
  writer: () => Promise<void>,
  read: () => Promise<readonly string[]>,
): Promise<{ readonly failures: readonly string[]; readonly reads: number }> {
  const failures: string[] = [];
  let reads = 0;
  let done = false;
  const reader = async () => {
    while (!done) {
      if (await readOnce(read, failures)) reads++;
    }
  };
  const write = async () => {
    try {
      await writer();
    } finally {
      done = true;
    }
  };
  await Promise.all([write(), ...Array.from({ length: READERS }, reader)]);
  return { failures, reads };
}

const backends: readonly (readonly [string, () => Promise<FilesystemDriver>])[] = [
  ["diskfs", () => openDiskfs()],
  ["tmpfs", async () => new TmpfsDriver()],
];

describe("rename over an existing file", () => {
  for (const [name, open] of backends) {
    test(
      `${name}: concurrent lookups, opens and reads see the old or the new file`,
      async () => {
        const root = await mountRoot(await open());
        await writeBytes(root, "index", enc.encode(payload(0)));
        const valid = new Set([payload(0)]);
        const { failures, reads } = await race(
          async () => {
            for (let round = 1; round <= ROUNDS; round++) {
              valid.add(payload(round));
              await writeBytes(root, "index.lock", enc.encode(payload(round)));
              await root.rename("index.lock", "index");
            }
          },
          async () => {
            await root.stat("index");
            const text = await readThroughFd(root, "index");
            const { bytes } = await root.readFile("index");
            return [
              ...(valid.has(text) ? [] : [`fd read saw ${JSON.stringify(text.slice(0, 24))}`]),
              ...(valid.has(dec.decode(bytes)) ? [] : ["readFile saw a partial payload"]),
            ];
          },
        );
        expect(failures).toEqual([]);
        expect(reads).toBeGreaterThan(0);
        expect(dec.decode((await root.readFile("index")).bytes)).toBe(payload(ROUNDS));
        await expect(root.stat("index.lock")).rejects.toMatchObject({ errno: Errno.ENOENT });
      },
      HANG_CAP_MS,
    );

    test(
      `${name}: concurrent readlink sees the old or the new symlink target`,
      async () => {
        const root = await mountRoot(await open());
        await root.symlink("target-0", "link");
        const valid = new Set(["target-0"]);
        const { failures, reads } = await race(
          async () => {
            for (let round = 1; round <= ROUNDS; round++) {
              valid.add(`target-${round}`);
              await root.replaceSymlink("link", `target-${round}`);
            }
          },
          async () => {
            const target = dec.decode(await root.readlink("link"));
            return valid.has(target) ? [] : [`readlink saw ${target}`];
          },
        );
        expect(failures).toEqual([]);
        expect(reads).toBeGreaterThan(0);
        expect(dec.decode(await root.readlink("link"))).toBe(`target-${ROUNDS}`);
      },
      HANG_CAP_MS,
    );
  }
});

/** A one-shot gate: `pause()` parks its caller until `release()`. */
function gate(): {
  readonly reached: Promise<void>;
  readonly pause: () => Promise<void>;
  readonly release: () => void;
} {
  let reach: () => void = () => {};
  let release: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pause = async () => {
    reach();
    await released;
  };
  return { reached, pause, release };
}

type Ref = unknown;
/** The driver internals these tests hold at a chosen point. */
interface DiskfsInternals {
  roots: { dirEntries: Ref };
  btree: {
    getRaw(root: Ref, key: Uint8Array): Promise<unknown>;
    put(root: Ref, key: Uint8Array, value: Uint8Array): Promise<Ref>;
    delete(root: Ref, key: Uint8Array): Promise<Ref>;
  };
  updatePendingNodeInPlace(...args: unknown[]): Ref;
  deleteInodeAndBlocks(ino: bigint): Promise<void>;
}

function internals(driver: DiskfsDriver): DiskfsInternals {
  return driver as unknown as DiskfsInternals;
}

/** Park the first `driver.lookup` of `name` after it resolves, before the walk uses its inode. */
function holdLookup(driver: DiskfsDriver, name: string): ReturnType<typeof gate> {
  const held = gate();
  const lookup = driver.lookup.bind(driver);
  let armed = true;
  driver.lookup = async (caller, dir, entry) => {
    const found = await lookup(caller, dir, entry);
    if (armed && dec.decode(entry) === name) {
      armed = false;
      await held.pause();
    }
    return found;
  };
  return held;
}

/** Park the first `driver.readlink` of `ino` before it reads the link. */
function holdReadlink(driver: DiskfsDriver, ino: bigint): ReturnType<typeof gate> {
  const held = gate();
  const readlink = driver.readlink.bind(driver);
  let armed = true;
  driver.readlink = async (caller, target) => {
    if (armed && target === ino) {
      armed = false;
      await held.pause();
    }
    return readlink(caller, target);
  };
  return held;
}

describe("diskfs reads racing a replacement", () => {
  test(
    "a lookup that read the old entry returns the old inode without reviving it",
    async () => {
      const driver = await openDiskfs();
      const root = await mountRoot(driver);
      await writeBytes(root, "index", enc.encode("old"));
      await writeBytes(root, "index.lock", enc.encode("new"));
      const oldIno = (await root.stat("index")).ino;

      // Hold the lookup inside its entry read, the window a whole rename can land in.
      const rootIno = (await root.stat(".")).ino;
      const entryKey = encodeDirEntryKey(rootIno, enc.encode("index"));
      const { btree } = internals(driver);
      const getRaw = btree.getRaw.bind(btree);
      const held = gate();
      let armed = true;
      btree.getRaw = async (tree, key) => {
        if (armed && Buffer.from(key).equals(entryKey)) {
          armed = false;
          await held.pause();
        }
        return getRaw(tree, key);
      };

      const lookup = driver.lookup(ROOT_CALLER, rootIno, enc.encode("index"));
      await held.reached;
      await root.rename("index.lock", "index");
      const freed = { errno: Errno.ENOENT };
      await expect(driver.getattr(ROOT_CALLER, oldIno)).rejects.toMatchObject(freed);
      held.release();
      expect((await lookup)?.inode.ino).toBe(oldIno);
      // The snapshot read must not put the freed inode back where later reads find it.
      await expect(driver.getattr(ROOT_CALLER, oldIno)).rejects.toMatchObject(freed);
      expect(dec.decode((await root.readFile("index")).bytes)).toBe("new");
    },
    HANG_CAP_MS,
  );

  for (const outcome of ["publishes", "rolls back"] as const) {
    test(
      `a lookup that starts after a page rewrite sees a whole tree when the op ${outcome}`,
      async () => {
        const driver = await openDiskfs();
        const root = await mountRoot(driver);
        // The first create leaves the directory's entry page pending, so the next rewrites it.
        await writeBytes(root, "a", enc.encode("a"));
        const aIno = (await root.stat("a")).ino;
        const rootIno = (await root.stat(".")).ino;

        const inner = internals(driver);
        let rewrites = 0;
        const rewrite = inner.updatePendingNodeInPlace.bind(driver);
        inner.updatePendingNodeInPlace = (...args) => {
          rewrites++;
          return rewrite(...args);
        };
        // Park the op after it rewrites the entry page and before it publishes the new root.
        const put = inner.btree.put.bind(inner.btree);
        const held = gate();
        let armed = true;
        inner.btree.put = async (tree, key, value) => {
          const entries = tree === inner.roots.dirEntries;
          const before = rewrites;
          const next = await put(tree, key, value);
          if (!armed || !entries || rewrites === before) return next;
          armed = false;
          await held.pause();
          if (outcome === "rolls back") throw new VfsErrnoError(Errno.EIO, "injected fault");
          return next;
        };

        const create = writeBytes(root, "b", enc.encode("b")).then(
          () => "created",
          (err: unknown) => errorLabel(err),
        );
        await held.reached;
        const lookup = driver.lookup(ROOT_CALLER, rootIno, enc.encode("a"));
        held.release();
        expect((await lookup)?.inode.ino).toBe(aIno);
        if (outcome === "publishes") {
          expect(await create).toBe("created");
          expect(dec.decode((await root.readFile("b")).bytes)).toBe("b");
          return;
        }
        expect(await create).toBe(`errno ${Errno.EIO}: injected fault`);
        await expect(root.stat("b")).rejects.toMatchObject({ errno: Errno.ENOENT });
        expect(dec.decode((await root.readFile("a")).bytes)).toBe("a");
      },
      HANG_CAP_MS,
    );
  }

  test(
    "an open that races the old file's reclamation returns an fd on the new file",
    async () => {
      const driver = await openDiskfs();
      const root = await mountRoot(driver);
      await writeBytes(root, "index", enc.encode("old"));
      await writeBytes(root, "index.lock", enc.encode("new"));
      const oldIno = (await root.stat("index")).ino;
      const newIno = (await root.stat("index.lock")).ino;

      const walked = holdLookup(driver, "index");
      const open = root.open("index", { access: "read" });
      await walked.reached;

      // Park the rename inside the old inode's deletion, after its last pin check.
      const inner = internals(driver);
      const deleteInode = inner.deleteInodeAndBlocks.bind(driver);
      const deleting = gate();
      inner.deleteInodeAndBlocks = async (ino) => {
        if (ino === oldIno) await deleting.pause();
        return deleteInode(ino);
      };
      const rename = root.rename("index.lock", "index");
      await deleting.reached;

      // Let the open pin the walked inode, then finish the deletion.
      const pinned = gate();
      const tryRetain = driver.tryRetainOpen.bind(driver);
      driver.tryRetainOpen = (ino) => {
        const retained = tryRetain(ino);
        if (ino === oldIno) void pinned.pause();
        return retained;
      };
      const getattr = driver.getattr.bind(driver);
      driver.getattr = async (caller, ino) => {
        const record = await getattr(caller, ino);
        if (ino === oldIno) void pinned.pause();
        return record;
      };
      walked.release();
      await pinned.reached;
      deleting.release();

      const fd = await open;
      await rename;
      expect((await fd.stat()).ino).toBe(newIno);
      expect(dec.decode(await readAll(fd))).toBe("new");
      await fd.close();
    },
    HANG_CAP_MS,
  );

  test(
    "a walk through a symlink retargeted mid-walk follows the new target",
    async () => {
      const driver = await openDiskfs();
      const root = await mountRoot(driver);
      for (const version of ["v1", "v2"]) {
        await root.mkdir(version);
        await writeBytes(root, `${version}/file`, enc.encode(version));
      }
      for (const read of [
        async () => dec.decode((await root.readFile("current/file")).bytes),
        async () => String((await root.stat("current/file")).size),
      ]) {
        await root.replaceSymlink("current", "v1");
        const linkIno = (await root.stat("current", { follow: false })).ino;
        const linked = holdReadlink(driver, linkIno);
        const result = read();
        await linked.reached;
        await root.replaceSymlink("current", "v2");
        linked.release();
        expect(["v2", "2"]).toContain(await result);
      }
      await expect(root.readFile("current/missing")).rejects.toMatchObject({
        errno: Errno.ENOENT,
      });
    },
    HANG_CAP_MS,
  );

  test(
    "a worker path lookup reports a symlink unlinked after the walk as missing",
    async () => {
      const driver = await openDiskfs();
      const engine = await mountEngine(driver);
      const root = await engine.openRoot("/");
      await root.symlink("target", "link");

      const walked = holdLookup(driver, "link");
      const lookup = lookupPath(engine, "/link");
      await walked.reached;
      await root.unlink("link");
      walked.release();
      expect(await lookup).toBeUndefined();
    },
    HANG_CAP_MS,
  );
});

describe("diskfs reads during an op see the state before it", () => {
  /** Committed `index` and `index.lock`, so the rename copies every page it changes. */
  async function committedPair(): Promise<{
    readonly driver: DiskfsDriver;
    readonly root: Root;
    readonly rootIno: bigint;
    readonly oldIno: bigint;
    readonly newIno: bigint;
  }> {
    const driver = await openDiskfs();
    const root = await mountRoot(driver);
    await writeBytes(root, "index", enc.encode("old"));
    await writeBytes(root, "index.lock", enc.encode("new"));
    await root.sync();
    const [rootIno, oldIno, newIno] = await Promise.all(
      [".", "index", "index.lock"].map(async (path) => (await root.stat(path)).ino),
    );
    return { driver, root, rootIno: rootIno!, oldIno: oldIno!, newIno: newIno! };
  }

  function lookupIno(driver: DiskfsDriver, dir: bigint, name: string) {
    return driver.lookup(ROOT_CALLER, dir, enc.encode(name)).then((found) => found?.inode.ino);
  }

  test(
    "a lookup that started inside an op that rolls back reads the roots from before it",
    async () => {
      const { driver, root, rootIno, oldIno } = await committedPair();
      const { btree } = internals(driver);

      // Fail the rename at its first delete, after its destination put changed the working tree.
      const failing = gate();
      const del = btree.delete.bind(btree);
      let armed = true;
      btree.delete = async (tree, key) => {
        if (!armed) return del(tree, key);
        armed = false;
        await failing.pause();
        throw new VfsErrnoError(Errno.EIO, "injected fault");
      };
      // Park the lookup at its entry read, holding whatever roots it captured.
      const entryKey = encodeDirEntryKey(rootIno, enc.encode("index"));
      const getRaw = btree.getRaw.bind(btree);
      const parked = gate();
      let parkLookup = false;
      btree.getRaw = async (tree, key) => {
        if (parkLookup && Buffer.from(key).equals(entryKey)) {
          parkLookup = false;
          await parked.pause();
        }
        return getRaw(tree, key);
      };

      const rename = root.rename("index.lock", "index").then(
        () => "renamed",
        (err: unknown) => errorLabel(err),
      );
      await failing.reached;
      parkLookup = true;
      const lookup = lookupIno(driver, rootIno, "index");
      await parked.reached;
      failing.release();
      expect(await rename).toBe(`errno ${Errno.EIO}: injected fault`);
      // A later op allocates again, reusing what the rollback gave back.
      await writeBytes(root, "other", enc.encode("x".repeat(100)));
      parked.release();

      expect(await lookup).toBe(oldIno);
      expect(dec.decode((await root.readFile("index")).bytes)).toBe("old");
      expect(dec.decode((await root.readFile("index.lock")).bytes)).toBe("new");
    },
    HANG_CAP_MS,
  );

  test(
    "reads during a rename see neither name moved, and an fd they open keeps the old file",
    async () => {
      const { driver, root, rootIno, oldIno, newIno } = await committedPair();
      // Park the rename at its first delete, after its destination put changed the working tree.
      const { btree } = internals(driver);
      const del = btree.delete.bind(btree);
      const parked = gate();
      let armed = true;
      btree.delete = async (tree, key) => {
        if (armed) {
          armed = false;
          await parked.pause();
        }
        return del(tree, key);
      };

      const rename = root.rename("index.lock", "index");
      await parked.reached;
      expect(await lookupIno(driver, rootIno, "index")).toBe(oldIno);
      expect(await lookupIno(driver, rootIno, "index.lock")).toBe(newIno);
      const fd = await root.open("index", { access: "read" });
      expect((await fd.stat()).ino).toBe(oldIno);
      parked.release();
      await rename;

      expect(await lookupIno(driver, rootIno, "index")).toBe(newIno);
      expect(await lookupIno(driver, rootIno, "index.lock")).toBeUndefined();
      expect((await fd.stat()).nlink).toBe(0n);
      expect(dec.decode(await readAll(fd))).toBe("old");
      await fd.close();
      await root.sync();
      await expect(driver.getattr(ROOT_CALLER, oldIno)).rejects.toMatchObject({
        errno: Errno.ENOENT,
      });
    },
    HANG_CAP_MS,
  );
});

describe("diskfs rename over an existing file frees the old inode", () => {
  const OLD_BLOCKS = 256n;
  /** Tree, allocator and root pages the rename's own commits write. */
  const METADATA_SLACK = 32n;
  const oldBytes = new Uint8Array(Number(OLD_BLOCKS) * BLOCK_SIZE).fill(0x5a);

  async function settle(driver: DiskfsDriver, root: Root): Promise<bigint> {
    // A second commit retires the fallback root that still names the old blocks.
    await root.sync();
    await driver.rotateFallbackSlot();
    await driver.collectGarbage();
    return driver.currentAllocatedBlocks;
  }

  test(
    "frees the old storage once no fd holds it",
    async () => {
      const driver = await openDiskfs();
      const root = await mountRoot(driver);
      await writeBytes(root, "index", oldBytes);
      const oldIno = (await root.stat("index")).ino;
      const withOld = await settle(driver, root);

      await writeBytes(root, "index.lock", enc.encode("new"));
      await root.rename("index.lock", "index");
      const afterRename = await settle(driver, root);

      expect(withOld - afterRename).toBeGreaterThanOrEqual(OLD_BLOCKS - METADATA_SLACK);
      await expect(driver.getattr(ROOT_CALLER, oldIno)).rejects.toMatchObject({
        errno: Errno.ENOENT,
      });
      expect(dec.decode((await root.readFile("index")).bytes)).toBe("new");
    },
    HANG_CAP_MS,
  );

  test(
    "an fd open on the old file keeps reading it until it closes",
    async () => {
      const driver = await openDiskfs();
      const root = await mountRoot(driver);
      await writeBytes(root, "index", oldBytes);
      const withOld = await settle(driver, root);
      const fd = await root.open("index", { access: "read" });

      await writeBytes(root, "index.lock", enc.encode("new"));
      await root.rename("index.lock", "index");
      const whileOpen = await settle(driver, root);
      expect(withOld - whileOpen).toBeLessThan(METADATA_SLACK);
      expect(await readAll(fd)).toEqual(oldBytes);
      expect((await fd.stat()).nlink).toBe(0n);
      expect(dec.decode((await root.readFile("index")).bytes)).toBe("new");

      await fd.close();
      const afterClose = await settle(driver, root);
      expect(withOld - afterClose).toBeGreaterThanOrEqual(OLD_BLOCKS - METADATA_SLACK);
    },
    HANG_CAP_MS,
  );
});

describe("diskfs rename over an existing file is crash consistent", () => {
  const OLD = "old index";
  const NEW = "new index";

  /** A volume with a durable `index`, and `index.lock` durable but not yet renamed. */
  async function prepare(): Promise<{ readonly disk: FaultingMemoryDisk; readonly root: Root }> {
    const disk = new FaultingMemoryDisk();
    const root = await mountRoot(await openDiskfs(disk));
    await writeBytes(root, "index", enc.encode(OLD));
    await writeBytes(root, "index.lock", enc.encode(NEW));
    await root.sync();
    return { disk, root };
  }

  /** Reopen the durable image and require the whole rename to be present or absent. */
  async function expectOldOrNew(disk: FaultingMemoryDisk): Promise<string> {
    const root = await mountRoot(await openDiskfs(disk.cloneAfterCrash()));
    const index = dec.decode((await root.readFile("index")).bytes);
    const lock = await root.readFile("index.lock").then(
      ({ bytes }) => dec.decode(bytes),
      (err: unknown) => {
        if (err instanceof VfsErrnoError && err.errno === Errno.ENOENT) return undefined;
        throw err;
      },
    );
    expect(index === OLD ? [OLD, NEW] : [NEW, undefined]).toEqual([index, lock]);
    return index;
  }

  async function commitRename(root: Root): Promise<void> {
    await root.rename("index.lock", "index");
    await root.sync().catch(() => undefined);
  }

  test(
    "a crash before the commit lands keeps the old file",
    async () => {
      const { disk, root } = await prepare();
      await root.rename("index.lock", "index");
      expect(await expectOldOrNew(disk)).toBe(OLD);
    },
    HANG_CAP_MS,
  );

  test(
    "a completed commit holds the new file",
    async () => {
      const { disk, root } = await prepare();
      await commitRename(root);
      expect(await expectOldOrNew(disk)).toBe(NEW);
    },
    HANG_CAP_MS,
  );

  test(
    "every interrupted block write and root publication leaves the old file or the new one",
    async () => {
      const probe = await prepare();
      const before = probe.disk.writeCount;
      await commitRename(probe.root);
      const commitWrites = probe.disk.writeCount - before;
      expect(commitWrites).toBeGreaterThan(0);

      const outcomes: string[] = [];
      for (let write = 1; write <= commitWrites; write++) {
        const { disk, root } = await prepare();
        disk.faults.failWriteCount = disk.writeCount + write;
        await commitRename(root);
        // The disk clears a fault once it fires.
        expect(disk.faults.failWriteCount).toBeUndefined();
        outcomes.push(await expectOldOrNew(disk));
      }
      const publicationFaults = [
        "failDataFlush",
        "failMetaWrite",
        "tearMetaSlotNext",
        "failMetaFlush",
      ] as const;
      for (const fault of publicationFaults) {
        const { disk, root } = await prepare();
        disk.faults[fault] = true;
        await commitRename(root);
        expect(disk.faults[fault]).toBe(false);
        outcomes.push(await expectOldOrNew(disk));
      }
      expect(outcomes).toContain(OLD);
    },
    HANG_CAP_MS,
  );
});
