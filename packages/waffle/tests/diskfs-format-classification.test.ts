import { beforeAll, describe, expect, test } from "bun:test";
import { crc32 } from "../vfs/diskfs/crc32.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import {
  CorruptDiskError,
  decodeSuperblockSlot,
  unpackPbn,
  type BlockAddress,
} from "../vfs/diskfs/format.js";
import { metaSlotImage } from "../vfs/diskfs/idb-disk.js";
import { bootstrapDiskfsVolume } from "../vfs/diskfs/public-ops.js";
import { createEmptyRoots, decodeRootRecord, encodeRootRecord } from "../vfs/diskfs/root-record.js";
import { BLOCK_SIZE } from "../vfs/types.js";

/*
 * A false UNSUPPORTED_FORMAT makes the page offer to delete the workspace. Only a volume whose
 * superblock slots pass every version 1 check except the major version and the incompatible
 * feature bits, and whose active root's incarnation and checksum verify, may report it.
 */

const CRC_OFFSET = BLOCK_SIZE - 4;
const MAJOR = 8;
const HEADER_LENGTH = 12;
const SEQUENCE = 32;
const ROOT_CRC = 56;
const INCOMPAT = 84;

interface Image {
  readonly slot0: Uint8Array;
  readonly slot1: Uint8Array;
  readonly root: Uint8Array;
}

let base: FaultingMemoryDisk;
let intact: Image;
let activeSlot: 0 | 1;
let rootAddress: BlockAddress;

beforeAll(async () => {
  const formatted = new FaultingMemoryDisk();
  const driver = await DiskfsDriver.open(formatted, { formatIfEmpty: true });
  await driver.release();
  base = formatted.cloneAfterCrash();
  const slots = [new Uint8Array(BLOCK_SIZE), new Uint8Array(BLOCK_SIZE)] as const;
  await base.readMeta(0, slots[0]);
  await base.readMeta(1, slots[1]);
  activeSlot = decodeSuperblockSlot(slots[0]) ? 0 : 1;
  const envelope = decodeSuperblockSlot(slots[activeSlot])!;
  rootAddress = unpackPbn(envelope.rootRef.pbn);
  const root = new Uint8Array(BLOCK_SIZE);
  await base.read(rootAddress, root);
  intact = { slot0: slots[0], slot1: slots[1], root };
});

/** Recompute a superblock slot's whole-slot CRC after `edit`. */
function resealSlot(slot: Uint8Array, edit: (bytes: Uint8Array, view: DataView) => void) {
  const bytes = new Uint8Array(slot);
  const view = new DataView(bytes.buffer);
  edit(bytes, view);
  view.setUint32(CRC_OFFSET, 0, true);
  view.setUint32(CRC_OFFSET, crc32(bytes, 0, BLOCK_SIZE), true);
  return bytes;
}

/** The intact image with its active slot edited and resealed. */
function withSlot(edit: (bytes: Uint8Array, view: DataView) => void, image = intact): Image {
  const slot = resealSlot(activeSlot === 0 ? image.slot0 : image.slot1, edit);
  return activeSlot === 0 ? { ...image, slot0: slot } : { ...image, slot1: slot };
}

/** The image with its root edited, the root CRC recomputed, and the superblock reference updated. */
function withRoot(edit: (bytes: Uint8Array) => void, image = intact): Image {
  const root = new Uint8Array(image.root);
  edit(root);
  const view = new DataView(root.buffer);
  const crc = crc32(root, 0, CRC_OFFSET);
  view.setUint32(CRC_OFFSET, crc, true);
  const resealed = withSlot((_bytes, slot) => slot.setUint32(ROOT_CRC, crc, true), image);
  return { ...resealed, root };
}

const flip = (offset: number) => (bytes: Uint8Array) => {
  bytes[offset] = bytes[offset]! ^ 0xff;
};
const futureMajor = (_bytes: Uint8Array, view: DataView) => view.setUint32(MAJOR, 2, true);
const unknownIncompat = (_bytes: Uint8Array, view: DataView) => view.setUint32(INCOMPAT, 1, true);

/** Open the image the way a mount does and report the outcome. */
async function classify(image: Image): Promise<string> {
  const disk = base.cloneAfterCrash({ readOnly: true });
  disk.overwriteDurableMeta(0, image.slot0);
  disk.overwriteDurableMeta(1, image.slot1);
  disk.overwriteDurableBlock(rootAddress, image.root);
  try {
    const driver = await DiskfsDriver.open(disk);
    await driver.release();
  } catch (error) {
    if (!(error instanceof CorruptDiskError)) throw error;
    return `${error.code}: ${error.message}`;
  }
  return "accepted";
}

/**
 * Classify the image the way mount does before it loads any tree: superblock selection and the
 * root record. Tree pages a newer incompatible feature may lay out differently stay out of it.
 */
async function bootstrapOutcome(image: Image): Promise<string> {
  const disk = base.cloneAfterCrash({ readOnly: true });
  disk.overwriteDurableMeta(0, image.slot0);
  disk.overwriteDurableMeta(1, image.slot1);
  disk.overwriteDurableBlock(rootAddress, image.root);
  try {
    await bootstrapDiskfsVolume(disk, {});
  } catch (error) {
    if (!(error instanceof CorruptDiskError)) throw error;
    return `${error.code}: ${error.message}`;
  }
  return "accepted";
}

const isUnsupported = (outcome: string) => outcome.startsWith("UNSUPPORTED_FORMAT");
const isClassifierByte = (offset: number) =>
  (offset >= MAJOR && offset < MAJOR + 4) || (offset >= INCOMPAT && offset < INCOMPAT + 4);

describe("volume format classification", () => {
  test("an intact version 1 volume mounts", async () => {
    expect(await classify(intact)).toBe("accepted");
  });

  test("a newer major version over an intact volume is UNSUPPORTED_FORMAT", async () => {
    expect(await classify(withSlot(futureMajor))).toBe(
      "UNSUPPORTED_FORMAT: Unsupported diskfs major version: 2",
    );
  });

  test("an unknown incompatible feature over an intact volume is UNSUPPORTED_FORMAT", async () => {
    expect(await classify(withSlot(unknownIncompat))).toBe(
      "UNSUPPORTED_FORMAT: Unsupported incompatible feature mask: 0x1",
    );
  });

  test("a major-2 slot claiming a longer header with nonzero bytes past 96 is CORRUPT_DISK", async () => {
    const image = withSlot((bytes, view) => {
      futureMajor(bytes, view);
      view.setUint32(HEADER_LENGTH, 128, true);
      bytes[100] = 1;
    });
    expect(await classify(image)).toBe("CORRUPT_DISK: Superblock header length is 128, not 96");
  });

  test("a major-2 slot with nonzero reserved bytes is CORRUPT_DISK", async () => {
    const image = withSlot((bytes, view) => {
      futureMajor(bytes, view);
      bytes[100] = 1;
    });
    expect(await classify(image)).toBe("CORRUPT_DISK: Superblock reserved space is not zero");
  });

  test("equal-sequence slots that differ only in reserved padding fail in either order", async () => {
    const clean = activeSlot === 0 ? intact.slot0 : intact.slot1;
    const padded = resealSlot(clean, (bytes) => {
      bytes[300] = 1;
    });
    const forward = await classify({ ...intact, slot0: clean, slot1: padded });
    const reverse = await classify({ ...intact, slot0: padded, slot1: clean });
    expect(forward).toBe("CORRUPT_DISK: Superblock reserved space is not zero");
    expect(reverse).toBe(forward);
  });

  test("equal-sequence slots that differ in a field fail in either order", async () => {
    const clean = activeSlot === 0 ? intact.slot0 : intact.slot1;
    const other = resealSlot(clean, (_bytes, view) => view.setUint32(68, 1, true));
    const forward = await classify({ ...intact, slot0: clean, slot1: other });
    const reverse = await classify({ ...intact, slot0: other, slot1: clean });
    expect(forward).toBe("CORRUPT_DISK: Conflicting equal-sequence superblock slots");
    expect(reverse).toBe(forward);
  });

  test("an incompatible feature never hides a root that fails its checksum", async () => {
    const image = withSlot(unknownIncompat);
    const root = new Uint8Array(image.root);
    flip(200)(root);
    expect(await classify({ ...image, root })).toBe("CORRUPT_DISK: Root record CRC mismatch");
  });

  test("an incompatible feature never hides a root with the wrong incarnation", async () => {
    const image = withRoot(flip(8), withSlot(unknownIncompat));
    expect(await classify(image)).toBe("CORRUPT_DISK: Root record incarnation mismatch");
  });

  test("an incompatible feature never hides a version 1 root with nextIno 0", async () => {
    const image = withRoot(
      (root) => new DataView(root.buffer).setBigUint64(16, 0n, true),
      withSlot(unknownIncompat),
    );
    expect(await classify(image)).toStartWith("CORRUPT_DISK: ");
  });

  test("a newer major version never hides a highWaterMark the version 1 root disagrees with", async () => {
    const image = withSlot((bytes, view) => {
      futureMajor(bytes, view);
      view.setBigUint64(72, view.getBigUint64(72, true) + 1n, true);
    });
    expect(await classify(image)).toBe(
      "CORRUPT_DISK: Superblock highWaterMark does not match root record",
    );
  });

  test("a newer major version over a root in another layout is UNSUPPORTED_FORMAT", async () => {
    const image = withRoot(
      (root) => new DataView(root.buffer).setUint32(4, 2, true),
      withSlot(futureMajor),
    );
    expect(await classify(image)).toBe("UNSUPPORTED_FORMAT: Unsupported diskfs major version: 2");
  });

  test("a newer major version over a deleting volume is UNSUPPORTED_FORMAT", async () => {
    const image = withSlot((bytes, view) => {
      futureMajor(bytes, view);
      view.setUint32(88, 2, true);
      bytes.fill(0, 40, 60);
    });
    expect(await classify(image)).toBe("UNSUPPORTED_FORMAT: Unsupported diskfs major version: 2");
  });

  test("a stale newer-sequence slot with a broken v1 invariant is CORRUPT_DISK", async () => {
    const image = withSlot((bytes, view) => {
      futureMajor(bytes, view);
      view.setBigUint64(SEQUENCE, view.getBigUint64(SEQUENCE, true) + 1n, true);
      view.setUint32(60, 0, true);
    });
    expect(await classify(image)).toBe(
      "CORRUPT_DISK: Superblock geometry is block=0, extent=8388608",
    );
  });
});

/*
 * Flip every byte of the active slot and of the root record of an intact image, resealing every
 * checksum so each flip reaches the semantic checks, and classify each image as mount does
 * before it loads any tree. Only a flip of the major version or the incompatible features may
 * read as a newer format, and the same flip on top of any other damage must not.
 */
describe("single-byte damage never reads as a newer format", () => {
  test("every superblock byte", async () => {
    const failures: string[] = [];
    for (let offset = 0; offset < CRC_OFFSET; offset++) {
      const single = await bootstrapOutcome(withSlot(flip(offset)));
      if (isClassifierByte(offset)) {
        if (!isUnsupported(single)) failures.push(`${offset}: ${single}`);
        continue;
      }
      if (isUnsupported(single)) failures.push(`${offset}: ${single}`);
      // The root still declares version 1, so it gets every version 1 check under any
      // superblock: a newer format is reported exactly when the flip alone would mount.
      const newerOk = single === "accepted";
      for (const newer of [futureMajor, unknownIncompat]) {
        const combined = await bootstrapOutcome(
          withSlot((bytes, view) => {
            newer(bytes, view);
            flip(offset)(bytes);
          }),
        );
        if (isUnsupported(combined) !== newerOk) {
          failures.push(`${offset} with ${newer.name}: ${combined} (alone: ${single})`);
        }
      }
    }
    expect(failures).toEqual([]);
  }, 120_000);

  test("every root record byte", async () => {
    const failures: string[] = [];
    for (let offset = 0; offset < CRC_OFFSET; offset++) {
      const single = await bootstrapOutcome(withRoot(flip(offset)));
      if (isUnsupported(single)) failures.push(`${offset}: ${single}`);
      // Under a newer superblock, a root that still declares version 1 is checked in full; a
      // flip of its magic or version makes it another layout, which this build cannot judge.
      if (offset < 8) continue;
      const combined = await bootstrapOutcome(withRoot(flip(offset), withSlot(unknownIncompat)));
      if (isUnsupported(combined) !== (single === "accepted")) {
        failures.push(`${offset} with incompat: ${combined} (alone: ${single})`);
      }
    }
    expect(failures).toEqual([]);
  }, 120_000);

  test("an unresealed flip of any root byte stays CORRUPT_DISK under a newer superblock", async () => {
    const image = withSlot(unknownIncompat);
    const failures: string[] = [];
    for (let offset = 0; offset < BLOCK_SIZE; offset++) {
      const root = new Uint8Array(image.root);
      flip(offset)(root);
      const outcome = await bootstrapOutcome({ ...image, root });
      if (outcome !== "CORRUPT_DISK: Root record CRC mismatch")
        failures.push(`${offset}: ${outcome}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});

describe("root record decoding", () => {
  function rootOutcome(change: { readonly version?: number; readonly incarnation?: bigint }) {
    const page = encodeRootRecord({
      version: 1,
      incarnation: 3n,
      nextIno: 2n,
      nextIncarnation: 4n,
      mutationSeq: 0n,
      ownerEpoch: 1n,
      allocatedBlocks: 2n,
      highWaterMark: 4n,
      roots: createEmptyRoots(),
      ...change,
    });
    const ref = { pbn: 1n, incarnation: 3n, crc: crc32(page, 0, CRC_OFFSET) };
    try {
      decodeRootRecord(page, ref);
    } catch (error) {
      expect(error).toBeInstanceOf(CorruptDiskError);
      return `${(error as CorruptDiskError).code}: ${(error as Error).message}`;
    }
    return "accepted";
  }

  test("a version 1 root record decodes", () => {
    expect(rootOutcome({})).toBe("accepted");
  });

  test.each([0, 2])("root record version %i under a version 1 superblock is CORRUPT_DISK", (v) => {
    expect(rootOutcome({ version: v })).toBe(
      `CORRUPT_DISK: Root record version ${v} under a version 1 superblock`,
    );
  });

  test("a root record with incarnation 0 is CORRUPT_DISK", () => {
    expect(rootOutcome({ incarnation: 0n })).toBe("CORRUPT_DISK: Root record incarnation is zero");
  });
});

describe("IndexedDB meta records", () => {
  /** A valid slot whose CRC ends in a zero byte, so zero padding would restore it. */
  function slotEndingInZero(): Uint8Array {
    const slot = activeSlot === 0 ? intact.slot0 : intact.slot1;
    for (let pad = 1; pad < 1 << 16; pad++) {
      const candidate = resealSlot(slot, (_bytes, view) => view.setUint32(68, pad, true));
      if (candidate[CRC_OFFSET + 3] === 0) return candidate;
    }
    throw new Error("no slot with a zero final CRC byte");
  }

  test("an exact 4 KiB record is the slot", () => {
    expect(metaSlotImage({ value: intact.slot0 })).toEqual(new Uint8Array(intact.slot0));
  });

  test("only an absent key is an empty slot", () => {
    expect(metaSlotImage(undefined)).toEqual(new Uint8Array(BLOCK_SIZE));
  });

  test.each([
    ["a 4,095-byte record padded back to a valid slot", (slot: Uint8Array) => slot.slice(0, -1)],
    [
      "a 4,097-byte record whose prefix is a valid slot",
      (slot: Uint8Array) => Uint8Array.from([...slot, 0x5a]),
    ],
    ["a record that is not bytes", () => "WAFFLEFS"],
    ["an all-zero record", () => new Uint8Array(BLOCK_SIZE)],
    ["a stored undefined", () => undefined],
  ])("%s reads as torn, never as a valid or empty slot", (_label, stored) => {
    const slot = slotEndingInZero();
    expect(decodeSuperblockSlot(slot)).toBeDefined();
    const image = metaSlotImage({ value: stored(slot) });
    expect(decodeSuperblockSlot(image)).toBeUndefined();
    expect(image).not.toEqual(new Uint8Array(BLOCK_SIZE));
  });

  test("a stored undefined slot beside an absent one is CORRUPT_DISK, never a fresh volume", async () => {
    const disk = new FaultingMemoryDisk();
    disk.overwriteDurableMeta(0, metaSlotImage({ value: undefined }));
    let outcome = "accepted";
    try {
      await DiskfsDriver.open(disk, { formatIfEmpty: true });
    } catch (error) {
      outcome = `${(error as CorruptDiskError).code}`;
    }
    expect(outcome).toBe("CORRUPT_DISK");
    expect(disk.publishCount).toBe(0);
  });
});
