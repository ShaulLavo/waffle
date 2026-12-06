import { describe, expect, test } from "bun:test";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import { PublicRootedHandle } from "../vfs/public/handles.js";
import { readBoundedBytes, validateReadFileMaxBytes } from "../vfs/rooted.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import {
  DEFAULT_READ_FILE_MAX_BYTES,
  MAX_READ_FILE_MAX_BYTES,
  type CallerContext,
  type ContentRoot,
  type InodeId,
} from "../vfs/types.js";

const enc = new TextEncoder();

async function catchErrno(promise: Promise<unknown>): Promise<VfsErrnoError> {
  try {
    await promise;
    throw new Error("Expected VfsErrnoError, but promise resolved");
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError);
    return error as VfsErrnoError;
  }
}

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<VfsErrnoError> {
  const err = await catchErrno(promise);
  expect(err.errno).toBe(errno);
  return err;
}

async function seedSealedFile(
  root: PublicRootedHandle,
  path: string,
  content: Uint8Array,
  operation: string,
): Promise<void> {
  const stage = await root.stageFile();
  if (content.byteLength > 0) await stage.write(content);
  await stage.finish();
  await stage.seal();
  await root.replaceFile(path, stage, {
    operation,
    exclusive: true,
    durability: "visible",
  });
}

class PinCountingTmpfsDriver extends TmpfsDriver {
  openPins = 0;
  revisionPins = 0;

  override retainOpen(inode: InodeId): void {
    this.openPins++;
    super.retainOpen(inode);
  }

  override releaseOpen(inode: InodeId): void {
    this.openPins--;
    super.releaseOpen(inode);
  }

  override async captureRevision(context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    const rev = await super.captureRevision(context, inode);
    this.revisionPins++;
    return rev;
  }

  override releaseRevision(revision: ContentRoot): void {
    this.revisionPins--;
    super.releaseRevision(revision);
  }
}

class ShortReadTmpfsDriver extends TmpfsDriver {
  truncateTo: number | undefined;

  override async readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    const pages = await super.readPages(revision, startPage, pageCount);
    const limit = this.truncateTo;
    if (limit === undefined) return pages;
    return pages.map((page) => page.subarray(0, Math.min(limit, page.byteLength)));
  }
}

class NoRevisionTmpfsDriver extends TmpfsDriver {
  shortLimit: number | undefined;
  readRangeCalls = 0;
  onReadRange?: (inode: InodeId, into: Uint8Array) => Promise<number> | undefined;

  override async captureRevision(): Promise<ContentRoot> {
    throw new VfsErrnoError(Errno.ENOTSUP, "revisions unsupported");
  }

  override readRange(
    context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    this.readRangeCalls++;
    const custom = this.onReadRange?.(inode, into);
    if (custom) return custom;
    const target = this.shortLimit === undefined ? into : into.subarray(0, this.shortLimit);
    return super.readRange(context, inode, offset, target);
  }
}

describe("rooted readFile maxBytes validation and bounded reader", () => {
  test("validateReadFileMaxBytes enforces default, bounds, and integer domain", () => {
    expect(validateReadFileMaxBytes(undefined)).toBe(DEFAULT_READ_FILE_MAX_BYTES);
    expect(validateReadFileMaxBytes(0)).toBe(0);
    expect(validateReadFileMaxBytes(MAX_READ_FILE_MAX_BYTES)).toBe(MAX_READ_FILE_MAX_BYTES);

    const invalid = [
      -1,
      -100,
      0.5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_READ_FILE_MAX_BYTES + 1,
    ];
    for (const bad of invalid) {
      expect(() => validateReadFileMaxBytes(bad)).toThrow(VfsErrnoError);
      try {
        validateReadFileMaxBytes(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(VfsErrnoError);
        expect((error as VfsErrnoError).errno).toBe(Errno.EINVAL);
      }
    }
  });

  test("readBoundedBytes trims short reads, invokes 0-byte reads, and rejects oversized reads", async () => {
    let calledWith: number | undefined;
    const empty = await readBoundedBytes(0n, 0, async (buf) => {
      calledWith = buf.byteLength;
      return 0;
    });
    expect(calledWith).toBe(0);
    expect(empty).toEqual(new Uint8Array(0));

    await expectErrno(
      readBoundedBytes(0n, 0, async () => {
        throw new VfsErrnoError(Errno.ENOENT, "vanished");
      }),
      Errno.ENOENT,
    );

    const exact = await readBoundedBytes(4n, 4, async (buf) => {
      buf.set([10, 20, 30, 40]);
      return 4;
    });
    expect(exact).toEqual(new Uint8Array([10, 20, 30, 40]));

    const short = await readBoundedBytes(6n, 6, async (buf) => {
      buf.set([1, 2, 3], 0);
      return 3;
    });
    expect(short.byteLength).toBe(3);
    expect(short).toEqual(new Uint8Array([1, 2, 3]));

    let readCalledOnOverflow = false;
    const defaultErr = await expectErrno(
      readBoundedBytes(5n, 4, async () => {
        readCalledOnOverflow = true;
        return 0;
      }),
      Errno.ERANGE,
    );
    expect(readCalledOnOverflow).toBe(false);
    expect(defaultErr.message).toBe("File exceeds maxBytes (4)");

    const customErr = await expectErrno(
      readBoundedBytes(5n, 4, async () => 0, "Linked file exceeds maxBytes"),
      Errno.ERANGE,
    );
    expect(customErr.message).toBe("Linked file exceeds maxBytes");
  });

  test("rooted and externally linked readFile enforce identical maxBytes, exact-limit, 0-byte, and ERANGE behavior", async () => {
    const driver = new PinCountingTmpfsDriver({
      budget: new TmpfsBudget(8 * 1024 * 1024),
      rootMode: 0o755,
    });
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver });
    const innerRoot = await engine.openRoot("/");
    const root = new PublicRootedHandle(Symbol("owner"), engine, innerRoot, driver, new Map());

    let stage: Awaited<ReturnType<PublicRootedHandle["stageTree"]>> | undefined;
    try {
      const payload = enc.encode("hello!");
      await seedSealedFile(root, "sealed.bin", payload, "op-sealed");
      await seedSealedFile(root, "empty.bin", new Uint8Array(0), "op-empty");

      stage = await root.stageTree();
      await stage.root.linkFrom(root, "sealed.bin", "linked.bin");
      await stage.root.linkFrom(root, "empty.bin", "linked-empty.bin");

      const pinsBeforeReads = driver.openPins;
      const revPinsBeforeReads = driver.revisionPins;

      // Invalid maxBytes rejected identically on both rooted and externally linked readFile.
      const invalidLimits = [-1, 1.5, Number.NaN, MAX_READ_FILE_MAX_BYTES + 1];
      for (const bad of invalidLimits) {
        const rootedErr = await expectErrno(
          root.readFile("sealed.bin", { maxBytes: bad }),
          Errno.EINVAL,
        );
        const linkedErr = await expectErrno(
          stage.root.readFile("linked.bin", { maxBytes: bad }),
          Errno.EINVAL,
        );
        expect(linkedErr.message).toBe(rootedErr.message);
      }

      // Size exceeding maxBytes fails with ERANGE on both paths.
      const rootedRange = await expectErrno(
        root.readFile("sealed.bin", { maxBytes: payload.byteLength - 1 }),
        Errno.ERANGE,
      );
      expect(rootedRange.message).toBe(`File exceeds maxBytes (${payload.byteLength - 1})`);

      const linkedRange = await expectErrno(
        stage.root.readFile("linked.bin", { maxBytes: payload.byteLength - 1 }),
        Errno.ERANGE,
      );
      expect(linkedRange.message).toBe("Linked file exceeds maxBytes");

      await expectErrno(root.readFile("sealed.bin", { maxBytes: 0 }), Errno.ERANGE);
      await expectErrno(stage.root.readFile("linked.bin", { maxBytes: 0 }), Errno.ERANGE);

      // Exact-limit reads succeed on both paths and preserve entry/content/metadata versions.
      const rootedExact = await root.readFile("sealed.bin", { maxBytes: payload.byteLength });
      const linkedExact = await stage.root.readFile("linked.bin", {
        maxBytes: payload.byteLength,
      });
      expect(rootedExact.bytes).toEqual(payload);
      expect(linkedExact.bytes).toEqual(payload);
      expect(linkedExact.version.file).toBe(rootedExact.version.file);
      expect(linkedExact.version.content).toBe(rootedExact.version.content);
      expect(linkedExact.version.metadata).toBe(rootedExact.version.metadata);

      // 0-byte reads succeed with maxBytes: 0 on both paths.
      const rootedEmpty = await root.readFile("empty.bin", { maxBytes: 0 });
      const linkedEmpty = await stage.root.readFile("linked-empty.bin", { maxBytes: 0 });
      expect(rootedEmpty.bytes).toEqual(new Uint8Array(0));
      expect(linkedEmpty.bytes).toEqual(new Uint8Array(0));

      // Every read (including EINVAL and ERANGE rejections) released its open/revision pins.
      expect(driver.openPins).toBe(pinsBeforeReads);
      expect(driver.revisionPins).toBe(revPinsBeforeReads);
    } finally {
      if (stage) await stage.abort();
      await root.close();
      await driver.release();
    }
  });

  test("externally linked readFile trims short reads without returning trailing zero bytes", async () => {
    const driver = new ShortReadTmpfsDriver({
      budget: new TmpfsBudget(8 * 1024 * 1024),
      rootMode: 0o755,
    });
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver });
    const innerRoot = await engine.openRoot("/");
    const root = new PublicRootedHandle(Symbol("owner"), engine, innerRoot, driver, new Map());

    let stage: Awaited<ReturnType<PublicRootedHandle["stageTree"]>> | undefined;
    try {
      await seedSealedFile(root, "sealed.bin", enc.encode("abcdef"), "op-short");
      stage = await root.stageTree();
      await stage.root.linkFrom(root, "sealed.bin", "linked.bin");
      driver.truncateTo = 3;
      const result = await stage.root.readFile("linked.bin", { maxBytes: 6 });
      expect(result.bytes).toEqual(enc.encode("abc"));
    } finally {
      if (stage) await stage.abort();
      await root.close();
      await driver.release();
    }
  });

  test("rooted ENOTSUP non-revision fallback trims short reads and enforces maxBytes", async () => {
    const driver = new NoRevisionTmpfsDriver({
      budget: new TmpfsBudget(8 * 1024 * 1024),
      rootMode: 0o755,
    });
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver });
    const root = await engine.openRoot("/");

    try {
      const f = await root.open("fallback.bin", { access: "write", create: true, exclusive: true });
      await f.write(enc.encode("abcdef"));
      await f.close();

      const empty = await root.open("zero.bin", { access: "write", create: true, exclusive: true });
      await empty.close();

      await expectErrno(root.readFile("fallback.bin", { maxBytes: 5 }), Errno.ERANGE);
      expect((await root.readFile("fallback.bin", { maxBytes: 6 })).bytes).toEqual(
        enc.encode("abcdef"),
      );
      const beforeZeroRead = driver.readRangeCalls;
      expect((await root.readFile("zero.bin", { maxBytes: 0 })).bytes).toEqual(new Uint8Array(0));
      expect(driver.readRangeCalls).toBe(beforeZeroRead + 1);

      // A 0-byte virtual file whose readRange sees a stale generation retries and reads the replacement.
      let replaced = false;
      driver.onReadRange = () => {
        if (replaced) return undefined;
        replaced = true;
        return root.unlink("zero.bin").then(async () => {
          const next = await root.open("zero.bin", {
            access: "write",
            create: true,
            exclusive: true,
          });
          await next.write(enc.encode("after-exec"));
          await next.close();
          throw new VfsErrnoError(Errno.ENOENT, "stale generation");
        });
      };
      expect((await root.readFile("zero.bin", { maxBytes: 16 })).bytes).toEqual(
        enc.encode("after-exec"),
      );
      driver.onReadRange = undefined;

      // A 0-byte virtual file whose entry vanishes fails ENOENT instead of succeeding as empty.
      const vanished = await root.open("vanish.bin", {
        access: "write",
        create: true,
        exclusive: true,
      });
      await vanished.close();
      driver.onReadRange = () =>
        root.unlink("vanish.bin").then(() => {
          throw new VfsErrnoError(Errno.ENOENT, "process exited");
        });
      await expectErrno(root.readFile("vanish.bin", { maxBytes: 0 }), Errno.ENOENT);
      driver.onReadRange = undefined;

      driver.shortLimit = 2;
      expect((await root.readFile("fallback.bin", { maxBytes: 6 })).bytes).toEqual(
        enc.encode("ab"),
      );
    } finally {
      await root.close();
      await driver.release();
    }
  });

  test("rooted readFile falls back to readRange when revision readPages throws ENOTSUP", async () => {
    const base = new PinCountingTmpfsDriver({
      budget: new TmpfsBudget(8 * 1024 * 1024),
      rootMode: 0o755,
    });
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: base });
    const root = await engine.openRoot("/");
    try {
      const f = await root.open("data.bin", { access: "write", create: true, exclusive: true });
      await f.write(enc.encode("fallback-ok"));
      await f.close();
      const origReadPages = base.readPages.bind(base);
      base.readPages = async () => {
        throw new VfsErrnoError(Errno.ENOTSUP, "readPages unsupported");
      };
      try {
        expect((await root.readFile("data.bin")).bytes).toEqual(enc.encode("fallback-ok"));
        expect(base.revisionPins).toBe(0);
      } finally {
        base.readPages = origReadPages;
      }
    } finally {
      await root.close();
      await base.release();
    }
  });
});
