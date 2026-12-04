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

async function mountRoot(driver: FilesystemDriver): Promise<Root> {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver });
  return engine.openRoot("/");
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
      try {
        failures.push(...(await read()));
        reads++;
      } catch (err) {
        failures.push(errorLabel(err));
      }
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

describe("diskfs lookup during rename over an existing file", () => {
  test(
    "a lookup that read the old entry returns the old inode after the rename frees it",
    async () => {
      const driver = await openDiskfs();
      const root = await mountRoot(driver);
      await writeBytes(root, "index", enc.encode("old"));
      await writeBytes(root, "index.lock", enc.encode("new"));
      const oldIno = (await root.stat("index")).ino;

      // Hold the lookup inside its entry read, the window a whole rename can land in.
      const rootIno = (await root.stat(".")).ino;
      const entryKey = encodeDirEntryKey(rootIno, enc.encode("index"));
      type GetRaw = (root: unknown, key: Uint8Array) => Promise<unknown>;
      const btree = (driver as unknown as { btree: { getRaw: GetRaw } }).btree;
      const getRaw = btree.getRaw.bind(btree);
      let resume: () => void = () => {};
      let held: () => void = () => {};
      const reachedEntry = new Promise<void>((resolve) => {
        held = resolve;
      });
      let armed = true;
      btree.getRaw = async (tree, key) => {
        if (armed && Buffer.from(key).equals(entryKey)) {
          armed = false;
          held();
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
        }
        return getRaw(tree, key);
      };

      const lookup = driver.lookup(ROOT_CALLER, rootIno, enc.encode("index"));
      await reachedEntry;
      await root.rename("index.lock", "index");
      await expect(driver.getattr(ROOT_CALLER, oldIno)).rejects.toMatchObject({
        errno: Errno.ENOENT,
      });
      resume();
      expect((await lookup)?.inode.ino).toBe(oldIno);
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
      () => undefined,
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
        outcomes.push(await expectOldOrNew(disk));
      }
      expect(outcomes).toContain(OLD);
    },
    HANG_CAP_MS,
  );
});
