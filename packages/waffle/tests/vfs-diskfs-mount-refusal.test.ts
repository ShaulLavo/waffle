import { describe, expect, test } from "bun:test";
import { BLOCK_SIZE } from "../vfs/index.js";
import {
  CorruptDiskError,
  DiskfsDriver,
  FORMAT_MAJOR_V1,
  FaultingMemoryDisk,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
} from "../vfs/diskfs/index.js";
import type { ExtentDisk } from "../vfs/diskfs/disk.js";
import { copyMetaSlot } from "../vfs/diskfs/idb-disk.js";

const enc = new TextEncoder();

type Slots = readonly [Uint8Array, Uint8Array];

/**
 * A memory disk with IndexedDB's two mount-time behaviours: superblock slots stored as raw values
 * (absent, or whatever was put) and an ownership claim. `events` records the claim and every
 * superblock read and write in order.
 */
interface ClaimingDisk {
  readonly disk: ExtentDisk;
  readonly image: FaultingMemoryDisk;
  readonly events: string[];
  /** Raw stored slots; when unset, the memory image's own slots serve reads. */
  stored?: readonly [unknown, unknown];
  /** Runs inside the claim, as an earlier owner's late commit would land just before the fence. */
  onClaim?: () => void;
}

function claiming(image = new FaultingMemoryDisk()): ClaimingDisk {
  const events: string[] = [];
  const state: { -readonly [K in keyof ClaimingDisk]: ClaimingDisk[K] } = {
    disk: image,
    image,
    events,
  };
  const overrides: Partial<ExtentDisk> = {
    async claimOwnership() {
      events.push("claim");
      state.onClaim?.();
    },
    async readMeta(slot, into) {
      events.push("read-meta");
      if (state.stored) copyMetaSlot(state.stored[slot], into);
      else await image.readMeta(slot, into);
    },
    async publishRoot(...args) {
      events.push("publish");
      await image.publishRoot(...args);
    },
  };
  state.disk = new Proxy(image, {
    get(target, key) {
      if (key in overrides) return Reflect.get(overrides, key);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return state;
}

async function expectCorrupt(promise: Promise<unknown>, code: CorruptDiskError["code"]) {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(CorruptDiskError);
  expect((error as CorruptDiskError).code).toBe(code);
}

async function readSlots(disk: ExtentDisk): Promise<Slots> {
  const slot0 = new Uint8Array(BLOCK_SIZE);
  const slot1 = new Uint8Array(BLOCK_SIZE);
  await disk.readMeta(0, slot0);
  await disk.readMeta(1, slot1);
  return [slot0, slot1];
}

function setSlots(disk: FaultingMemoryDisk, [slot0, slot1]: Slots): void {
  disk.overwriteDurableMeta(0, slot0);
  disk.overwriteDurableMeta(1, slot1);
}

/** A formatted volume with `files` committed: its image and its slots after each commit. */
async function volumeHistory(files: number) {
  const disk = new FaultingMemoryDisk();
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false });
  const history = [await readSlots(disk)];
  for (let file = 0; file < files; file++) {
    const stage = await driver.openFileStage({ mode: 0o644 });
    await driver.appendFileStage(stage, new Uint8Array(BLOCK_SIZE).fill(file + 1));
    await driver.commitFileStage(stage, 1n, enc.encode(`f${file}`));
    history.push(await readSlots(disk));
  }
  const uuid = driver.uuid;
  const sequence = driver.currentCommitSequence;
  await driver.release();
  return { image: disk.cloneAfterCrash(), history, uuid, sequence };
}

describe("diskfs refuses a mount without touching the volume", () => {
  const damaged: readonly (readonly [string, readonly [unknown, unknown]])[] = [
    ["a 16-byte zero-filled slot 0 beside an absent slot 1", [new Uint8Array(16), undefined]],
    ["a full zero-filled slot 0 beside an absent slot 1", [new Uint8Array(BLOCK_SIZE), undefined]],
    ["a torn 4,095-byte slot 1 beside an absent slot 0", [undefined, new Uint8Array(4095)]],
    ["a slot that holds no bytes", [undefined, "not a block"]],
  ];
  for (const [label, stored] of damaged) {
    test(`${label} is refused, never formatted`, async () => {
      const volume = claiming();
      volume.stored = stored;
      await expectCorrupt(DiskfsDriver.open(volume.disk, { formatIfEmpty: true }), "CORRUPT_DISK");
      expect(volume.events).not.toContain("claim");
      expect(volume.events).not.toContain("publish");
      expect(volume.image.totalStoredBlocks()).toBe(0);
    });
  }

  test("a damaged slot beside a valid one keeps the volume and its UUID", async () => {
    const { image, history, uuid } = await volumeHistory(0);
    const valid = history[0]!.find((slot) => decodeSuperblockSlot(slot));
    const volume = claiming(image);
    volume.stored = [valid, new Uint8Array(16)];
    const driver = await DiskfsDriver.open(volume.disk, { formatIfEmpty: true, autoGc: false });
    expect(driver.uuid).toEqual(uuid);
    await driver.release();
  });

  test("a future-format volume is refused before ownership is claimed", async () => {
    const { image, history } = await volumeHistory(1);
    const [slot0, slot1] = history.at(-1)!.map((slot) => {
      const envelope = decodeSuperblockSlot(slot);
      if (!envelope) return slot;
      return encodeSuperblockSlot({ ...envelope, majorVersion: FORMAT_MAJOR_V1 + 1 });
    });
    setSlots(image, [slot0!, slot1!]);
    const volume = claiming(image);
    await expectCorrupt(
      DiskfsDriver.open(volume.disk, { formatIfEmpty: true }),
      "UNSUPPORTED_FORMAT",
    );
    expect(volume.events).not.toContain("claim");
    expect(volume.events).not.toContain("publish");
  });

  test("a volume with both slots absent still formats, after the claim", async () => {
    const volume = claiming();
    volume.stored = [undefined, undefined];
    const driver = await DiskfsDriver.open(volume.disk, { formatIfEmpty: true, autoGc: false });
    const claim = volume.events.indexOf("claim");
    expect(claim).toBeGreaterThan(-1);
    expect(claim).toBeLessThan(volume.events.indexOf("publish"));
    expect(driver.currentCommitSequence).toBeGreaterThan(0n);
    await driver.release();
  });

  test("an accepted volume is reloaded under the claim", async () => {
    const { image, history, sequence } = await volumeHistory(2);
    // Validation sees an older root; an earlier owner's commit lands just before the fence.
    setSlots(image, history[1]!);
    const volume = claiming(image);
    volume.onClaim = () => setSlots(image, history[2]!);
    const driver = await DiskfsDriver.open(volume.disk, { autoGc: false });
    expect(driver.currentCommitSequence).toBe(sequence);
    await driver.release();
  });
});

describe("IndexedDB superblock slot images", () => {
  test("only an absent slot reads as empty", () => {
    const into = new Uint8Array(BLOCK_SIZE).fill(7);
    copyMetaSlot(undefined, into);
    expect(into.every((byte) => byte === 0)).toBe(true);
    for (const stored of [new Uint8Array(16), new Uint8Array(BLOCK_SIZE), new ArrayBuffer(8), 0]) {
      into.fill(7);
      copyMetaSlot(stored, into);
      expect(into.every((byte) => byte === 0xff)).toBe(true);
    }
  });

  test("a stored full slot reads back unchanged", async () => {
    const { history } = await volumeHistory(0);
    const slot = history[0]!.find((bytes) => decodeSuperblockSlot(bytes))!;
    const into: Uint8Array = new Uint8Array(BLOCK_SIZE);
    copyMetaSlot(slot.buffer.slice(0), into);
    expect(into).toEqual(slot);
  });
});
