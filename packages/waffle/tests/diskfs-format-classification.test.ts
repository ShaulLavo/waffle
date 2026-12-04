import { describe, expect, test } from "bun:test";
import { crc32 } from "../vfs/diskfs/crc32.js";
import {
  CorruptDiskError,
  EXTENT_SIZE,
  FORMAT_MAJOR_V1,
  LifecycleState,
  SUPERBLOCK_HEADER_LENGTH,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  selectSuperblock,
  type SuperblockEnvelope,
} from "../vfs/diskfs/format.js";
import { createEmptyRoots, decodeRootRecord, encodeRootRecord } from "../vfs/diskfs/root-record.js";
import { BLOCK_SIZE } from "../vfs/types.js";

/*
 * A false UNSUPPORTED_FORMAT makes the page offer to delete the workspace, so only a CRC-valid,
 * well-formed envelope whose sole difference is a newer version or feature may report it.
 */

const UUID = Uint8Array.from({ length: 16 }, (_, index) => index + 1);

const ACTIVE_V1: SuperblockEnvelope = {
  majorVersion: FORMAT_MAJOR_V1,
  headerLength: SUPERBLOCK_HEADER_LENGTH,
  uuid: UUID,
  commitSequence: 5n,
  rootRef: { pbn: 1n, incarnation: 1n, crc: 0 },
  blockSize: BLOCK_SIZE,
  extentSize: EXTENT_SIZE,
  compatFeatures: 0,
  highWaterMark: 4n,
  roCompatFeatures: 0,
  incompatFeatures: 0,
  lifecycle: LifecycleState.ACTIVE,
};

/** A CRC-valid slot holding `env` verbatim, including values the production encoder refuses. */
function rawSlot(env: SuperblockEnvelope): Uint8Array {
  const slot = encodeSuperblockSlot(ACTIVE_V1);
  const view = new DataView(slot.buffer);
  view.setUint32(8, env.majorVersion, true);
  slot.set(env.uuid, 16);
  view.setBigUint64(40, env.rootRef.pbn, true);
  view.setBigUint64(48, env.rootRef.incarnation, true);
  view.setUint32(56, env.rootRef.crc, true);
  view.setUint32(60, env.blockSize, true);
  view.setUint32(64, env.extentSize, true);
  view.setBigUint64(72, env.highWaterMark, true);
  view.setUint32(84, env.incompatFeatures, true);
  view.setUint32(88, env.lifecycle, true);
  view.setUint32(BLOCK_SIZE - 4, 0, true);
  view.setUint32(BLOCK_SIZE - 4, crc32(slot, 0, BLOCK_SIZE), true);
  return slot;
}

function selectionCode(change: Partial<SuperblockEnvelope>): string {
  const slot = rawSlot({ ...ACTIVE_V1, ...change });
  expect(decodeSuperblockSlot(slot)).toBeDefined();
  try {
    selectSuperblock(slot, new Uint8Array(BLOCK_SIZE));
  } catch (error) {
    expect(error).toBeInstanceOf(CorruptDiskError);
    return `${(error as CorruptDiskError).code}: ${(error as Error).message}`;
  }
  return "accepted";
}

describe("superblock classification", () => {
  test("a well-formed version 1 superblock is accepted", () => {
    expect(selectionCode({})).toBe("accepted");
  });

  test.each([
    ["major version 0", { majorVersion: 0 }, "Superblock major version 0 is reserved"],
    ["block size 0", { blockSize: 0 }, "Malformed superblock geometry: block=0, extent=8388608"],
    [
      "extent smaller than a block",
      { extentSize: 1024 },
      "Malformed superblock geometry: block=4096, extent=1024",
    ],
    [
      "a future major version with block size 0",
      { majorVersion: 2, blockSize: 0 },
      "Malformed superblock geometry: block=0, extent=8388608",
    ],
    [
      "an incompatible feature bit with an impossible active-root bound",
      { incompatFeatures: 1, rootRef: { pbn: 9n, incarnation: 1n, crc: 0 } },
      "ACTIVE superblock rootRef exceeds highWaterMark",
    ],
    [
      "a future major version with a null active root",
      { majorVersion: 2, rootRef: { pbn: 0xffff_ffff_ffff_ffffn, incarnation: 1n, crc: 0 } },
      "ACTIVE superblock has null root reference",
    ],
    ["lifecycle state 0", { lifecycle: 0 as 1 }, "Superblock lifecycle state 0 is reserved"],
    [
      "version 1 with a foreign but well-formed geometry",
      { blockSize: 8192 },
      "Version 1 superblock has foreign geometry: block=8192, extent=8388608",
    ],
    ["an all-zero UUID", { uuid: new Uint8Array(16) }, "Superblock UUID cannot be all-zero"],
  ])("%s is CORRUPT_DISK", (_label, change, message) => {
    expect(selectionCode(change)).toBe(`CORRUPT_DISK: ${message}`);
  });

  test.each([
    ["a future major version", { majorVersion: 2 }, "Unsupported diskfs major version: 2"],
    [
      "an unknown incompatible feature bit",
      { incompatFeatures: 4 },
      "Unsupported incompatible feature mask: 0x4",
    ],
    [
      "an unknown lifecycle state",
      { lifecycle: 99 as 1 },
      "Unknown superblock lifecycle state: 99",
    ],
    [
      "a future major version with its own geometry",
      { majorVersion: 2, blockSize: 16_384 },
      "Unsupported diskfs major version: 2",
    ],
  ])("%s is UNSUPPORTED_FORMAT", (_label, change, message) => {
    expect(selectionCode(change)).toBe(`UNSUPPORTED_FORMAT: ${message}`);
  });
});

describe("root record classification", () => {
  const ref = (page: Uint8Array) => ({
    pbn: 1n,
    incarnation: 3n,
    crc: crc32(page, 0, BLOCK_SIZE - 4),
  });

  function rootCode(change: { readonly version?: number; readonly incarnation?: bigint }): string {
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
    try {
      decodeRootRecord(page, ref(page));
    } catch (error) {
      expect(error).toBeInstanceOf(CorruptDiskError);
      return `${(error as CorruptDiskError).code}: ${(error as Error).message}`;
    }
    return "accepted";
  }

  test("a well-formed version 1 root record is accepted", () => {
    expect(rootCode({})).toBe("accepted");
  });

  test("root record version 0 is CORRUPT_DISK", () => {
    expect(rootCode({ version: 0 })).toBe("CORRUPT_DISK: Root record version 0 is reserved");
  });

  test("a future root record version with a wrong incarnation is CORRUPT_DISK", () => {
    expect(rootCode({ version: 2, incarnation: 9n })).toBe(
      "CORRUPT_DISK: Root record incarnation mismatch",
    );
  });

  test("a future root record version is UNSUPPORTED_FORMAT", () => {
    expect(rootCode({ version: 2 })).toBe("UNSUPPORTED_FORMAT: Unsupported root record version 2");
  });
});
