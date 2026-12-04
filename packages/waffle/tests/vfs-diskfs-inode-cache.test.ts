import { describe, expect, test } from "bun:test";
import { ROOT_CALLER, VfsEngine } from "../vfs/index.js";
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js";
import type { CowBTree } from "../vfs/diskfs/btree.js";
import { encodeInode, type DiskInode } from "../vfs/diskfs/codec.js";
import type { PhysicalRef } from "../vfs/diskfs/format.js";
import { DiskInodeCache } from "../vfs/diskfs/inode-cache.js";

const ROOT = {} as PhysicalRef;

function inode(ino: bigint, mode: number): DiskInode {
  return {
    ino,
    generation: 1n,
    kind: "file",
    mode,
    uid: 1000,
    gid: 1000,
    nlink: 1n,
    size: 0n,
    blocks: 0n,
    atimeNs: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
    contentVersion: 1n,
    metadataVersion: 1n,
    dirRevision: 0n,
    inodeSealed: false,
    treeSealed: false,
  };
}

/** A B-tree whose reads finish only when the test says so, returning what the old root held. */
function gatedTree(): {
  readonly btree: CowBTree;
  readonly reads: () => number;
  release(raw: Uint8Array | undefined): void;
} {
  let pending: ((raw: Uint8Array | undefined) => void) | undefined;
  let reads = 0;
  const btree = {
    getRaw: () => {
      reads++;
      return new Promise<Uint8Array | undefined>((resolve) => {
        pending = resolve;
      });
    },
  } as unknown as CowBTree;
  return {
    btree,
    reads: () => reads,
    release(raw) {
      pending?.(raw);
      pending = undefined;
    },
  };
}

function immediateTree(rows: ReadonlyMap<bigint, DiskInode>): {
  readonly btree: CowBTree;
  readonly reads: () => number;
} {
  let reads = 0;
  const btree = {
    getRaw: (_root: PhysicalRef, key: Uint8Array) => {
      reads++;
      const ino = new DataView(key.buffer, key.byteOffset + 1, 8).getBigUint64(0, false);
      const node = rows.get(ino);
      return Promise.resolve(node ? encodeInode(node) : undefined);
    },
  } as unknown as CowBTree;
  return { btree, reads: () => reads };
}

describe("DiskInodeCache generation gate", () => {
  test("a read that started before a mutation cannot overwrite the newer inode", async () => {
    const cache = new DiskInodeCache();
    const tree = gatedTree();
    const late = cache.load(tree.btree, ROOT, 7n);
    cache.remember(inode(7n, 0o600));
    tree.release(encodeInode(inode(7n, 0o644)));
    expect((await late)?.mode).toBe(0o644);
    const after = await cache.load(tree.btree, ROOT, 7n);
    expect(after?.mode).toBe(0o600);
    expect(tree.reads()).toBe(1);
  });

  test("a read that straddles a rollback cannot repopulate rolled-back metadata", async () => {
    const cache = new DiskInodeCache();
    const tree = gatedTree();
    const late = cache.load(tree.btree, ROOT, 9n);
    cache.clear();
    tree.release(encodeInode(inode(9n, 0o777)));
    await late;
    const reread = cache.load(tree.btree, ROOT, 9n);
    expect(tree.reads()).toBe(2);
    tree.release(encodeInode(inode(9n, 0o600)));
    expect((await reread)?.mode).toBe(0o600);
  });

  test("a read that straddles a delete does not resurrect the inode", async () => {
    const cache = new DiskInodeCache();
    const tree = gatedTree();
    const late = cache.load(tree.btree, ROOT, 11n);
    cache.delete(11n);
    tree.release(encodeInode(inode(11n, 0o644)));
    await late;
    const reread = cache.load(tree.btree, ROOT, 11n);
    expect(tree.reads()).toBe(2);
    tree.release(undefined);
    expect(await reread).toBeUndefined();
  });

  test("concurrent misses with no write in between are all cached", async () => {
    const cache = new DiskInodeCache();
    const rows = new Map([
      [3n, inode(3n, 0o600)],
      [4n, inode(4n, 0o640)],
    ]);
    const tree = immediateTree(rows);
    const [a, b] = await Promise.all([
      cache.load(tree.btree, ROOT, 3n),
      cache.load(tree.btree, ROOT, 4n),
    ]);
    expect(a?.mode).toBe(0o600);
    expect(b?.mode).toBe(0o640);
    await cache.load(tree.btree, ROOT, 3n);
    await cache.load(tree.btree, ROOT, 4n);
    expect(tree.reads()).toBe(2);
  });
});

describe("DiskInodeCache op overlay", () => {
  test("forgetting an op's writes keeps the published inodes and reads the working tree", async () => {
    const cache = new DiskInodeCache();
    const published = immediateTree(new Map([[5n, inode(5n, 0o600)]]));
    const working = immediateTree(new Map([[5n, inode(5n, 0o644)]]));
    expect((await cache.load(published.btree, ROOT, 5n))?.mode).toBe(0o600);

    cache.beginOp();
    cache.remember(inode(5n, 0o644));
    cache.remember(inode(6n, 0o700));
    cache.forgetOpWrites();
    // Reads still see the published inode without touching the tree.
    expect((await cache.load(published.btree, ROOT, 5n))?.mode).toBe(0o600);
    expect(published.reads()).toBe(1);
    // The op reads its own state from the working tree, never the published inode.
    expect((await cache.loadWorking(working.btree, ROOT, 5n))?.mode).toBe(0o644);
    expect(working.reads()).toBe(1);

    // Publishing an op the cache stopped tracking forgets the inodes it may have changed.
    cache.publishOp();
    expect((await cache.load(working.btree, ROOT, 5n))?.mode).toBe(0o644);
    expect(working.reads()).toBe(2);
  });
});

/** The driver internals an op nested in another op runs through. */
interface DiskfsOps {
  withOpRollback<T>(fn: () => Promise<T>): Promise<T>;
  requireInode(ino: bigint): Promise<DiskInode>;
  putInode(node: DiskInode): Promise<void>;
}

/** Set `ino`'s permission bits inside the in-flight op. */
async function setMode(ops: DiskfsOps, ino: bigint, mode: number): Promise<void> {
  const node = await ops.requireInode(ino);
  await ops.putInode({ ...node, mode: (node.mode & ~0o7777) | mode });
}

/** A nested op that rewrites the inode the outer op wrote, then fails. */
function overwriteThenFail(ops: DiskfsOps, ino: bigint): Promise<never> {
  return ops.withOpRollback(async () => {
    await setMode(ops, ino, 0o700);
    expect((await ops.requireInode(ino)).mode & 0o7777).toBe(0o700);
    throw new Error("nested op fails");
  });
}

describe("diskfs ops nested in an op", () => {
  test("a nested op that rewrites an inode and rolls back leaves the outer op its own write", async () => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      autoGc: false,
      formatIfEmpty: true,
    });
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver });
    const root = await engine.openRoot("/");
    await (await root.open("a", { access: "write", create: true, mode: 0o600 })).close();
    await root.sync();
    const { ino } = await root.stat("a");
    const ops = driver as unknown as DiskfsOps;

    const seen = await ops.withOpRollback(async () => {
      await setMode(ops, ino, 0o644);
      await expect(overwriteThenFail(ops, ino)).rejects.toThrow("nested op fails");
      // A read while the outer op is open loads the published inode from before it.
      expect((await driver.getattr(ROOT_CALLER, ino)).mode & 0o7777).toBe(0o600);
      return (await ops.requireInode(ino)).mode & 0o7777;
    });
    expect(seen).toBe(0o644);
    expect((await root.stat("a")).mode & 0o7777).toBe(0o644);
    await driver.release();
  });
});
