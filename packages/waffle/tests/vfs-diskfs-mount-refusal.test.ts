import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BLOCK_SIZE, Errno, VfsErrnoError } from "../vfs/index.js";
import {
  CorruptDiskError,
  DiskfsDriver,
  FORMAT_MAJOR_V1,
  FaultingMemoryDisk,
  LifecycleState,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  unpackPbn,
} from "../vfs/diskfs/index.js";
import type { ExtentDisk, SelectVolumeRoot } from "../vfs/diskfs/disk.js";
import { crc32 } from "../vfs/diskfs/crc32.js";
import { IndexedDbExtentDisk, metaSlotImage } from "../vfs/diskfs/idb-disk.js";
import { readVolumeHeadInOrder } from "../vfs/diskfs/volume-head.js";
import { applyDiskRecords, type DiskRecord } from "../testing/indexeddb-disk-records.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js";

const enc = new TextEncoder();
const EPOCH_KEY = ["ctrl", "epoch"];
const META_KEYS: readonly [IDBValidKey, IDBValidKey] = [
  ["meta", 0],
  ["meta", 1],
];

type Slots = readonly [Uint8Array, Uint8Array];
/** Stored slot bytes, undefined where the slot is absent. */
type StoredSlots = readonly [Uint8Array | undefined, Uint8Array | undefined];
type DiskRecords = readonly DiskRecord[];

async function expectCorrupt(promise: Promise<unknown>, code: CorruptDiskError["code"]) {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(CorruptDiskError);
  expect((error as CorruptDiskError).code).toBe(code);
}

function decodeStored(slot: Uint8Array | undefined) {
  return slot ? decodeSuperblockSlot(slot) : undefined;
}

function newestSlot([slot0, slot1]: StoredSlots): 0 | 1 {
  const sequence0 = decodeStored(slot0)?.commitSequence ?? -1n;
  const sequence1 = decodeStored(slot1)?.commitSequence ?? -1n;
  return sequence0 > sequence1 ? 0 : 1;
}

function newest(slots: StoredSlots) {
  const envelope = decodeStored(slots[newestSlot(slots)]);
  if (!envelope) throw new Error("No valid superblock slot");
  return envelope;
}

function newestRootKey(slots: StoredSlots): IDBValidKey {
  const { extent, block } = unpackPbn(newest(slots).rootRef.pbn);
  return ["block", extent, block];
}

/**
 * A memory disk with an observable ownership claim. `events` records the claim, every volume
 * head read, and every root publish in order.
 */
interface ClaimingDisk {
  readonly disk: ExtentDisk;
  readonly image: FaultingMemoryDisk;
  readonly events: string[];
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
    readVolumeHead(selectRoot: SelectVolumeRoot) {
      events.push("read-head");
      return readVolumeHeadInOrder(image, selectRoot);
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

async function commitFile(driver: DiskfsDriver, file: number): Promise<void> {
  const stage = await driver.openFileStage({ mode: 0o644 });
  await driver.appendFileStage(stage, new Uint8Array(BLOCK_SIZE).fill(file + 1));
  await driver.commitFileStage(stage, 1n, enc.encode(`f${file}`));
}

/** A formatted memory volume with `files` committed: its image and its slots after each commit. */
async function memoryHistory(files: number) {
  const disk = new FaultingMemoryDisk();
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false });
  const history = [await readSlots(disk)];
  for (let file = 0; file < files; file++) {
    await commitFile(driver, file);
    history.push(await readSlots(disk));
  }
  const sequence = driver.currentCommitSequence;
  await driver.release();
  return { image: disk.cloneAfterCrash(), history, sequence };
}

describe("diskfs claims ownership only after the volume validates", () => {
  test("a future-format volume is refused before the claim", async () => {
    const { image, history } = await memoryHistory(1);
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
    expect(volume.events).toEqual(["read-head"]);
  });

  test("an empty volume is claimed before it is formatted", async () => {
    const volume = claiming();
    const driver = await DiskfsDriver.open(volume.disk, { formatIfEmpty: true, autoGc: false });
    expect(volume.events.slice(0, 4)).toEqual(["read-head", "claim", "read-head", "publish"]);
    await driver.release();
  });

  test("an accepted volume is reloaded under the claim", async () => {
    const { image, history, sequence } = await memoryHistory(2);
    // Validation sees an older root; an earlier owner's commit lands just before the fence.
    setSlots(image, history[1]!);
    const volume = claiming(image);
    volume.onClaim = () => setSlots(image, history[2]!);
    const driver = await DiskfsDriver.open(volume.disk, { autoGc: false });
    expect(driver.currentCommitSequence).toBe(sequence);
    await driver.release();
  });
});

describe("IndexedDB volumes refuse a mount without changing it", () => {
  const name = "mount-refusal";
  let storage: FakeBrowserStorage;

  beforeEach(() => {
    storage = installFakeBrowserStorage();
  });
  afterEach(() => storage.restore());

  function openDisk(options: { readonly create?: boolean; readonly signal?: AbortSignal } = {}) {
    return IndexedDbExtentDisk.open({ workspaceId: name, dbName: name, ...options });
  }

  function sameKey(left: IDBValidKey, right: IDBValidKey): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function request<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function rawDatabase(): Promise<IDBDatabase> {
    return request(indexedDB.open(name, 1));
  }

  /** Every record in the volume, keys and values in key order. */
  async function records(): Promise<DiskRecords> {
    const db = await rawDatabase();
    try {
      const store = db.transaction("disk", "readonly").objectStore("disk");
      const [keys, values] = await Promise.all([
        request(store.getAllKeys()),
        request(store.getAll()),
      ]);
      return keys.map((key, i) => [key, values[i]] as const);
    } finally {
      db.close();
    }
  }

  async function epoch(): Promise<unknown> {
    const all = await records();
    return all.find(([key]) => sameKey(key, EPOCH_KEY))?.[1];
  }

  async function writeRecords(puts: DiskRecords, deletes: readonly IDBValidKey[] = []) {
    const db = await rawDatabase();
    try {
      await applyDiskRecords(db, puts, deletes);
    } finally {
      db.close();
    }
  }

  /** A formatted IndexedDB volume with `files` committed, and its records after each commit. */
  async function volumeHistory(files: number) {
    const driver = await DiskfsDriver.open(await openDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    });
    const history = [await records()];
    for (let file = 0; file < files; file++) {
      await commitFile(driver, file);
      history.push(await records());
    }
    await driver.release();
    return history;
  }

  function slotsOf(all: DiskRecords): StoredSlots {
    const slot = (key: IDBValidKey) =>
      all.find(([stored]) => sameKey(stored, key))?.[1] as Uint8Array | undefined;
    return [slot(META_KEYS[0]), slot(META_KEYS[1])];
  }

  const damaged: readonly (readonly [string, DiskRecords])[] = [
    ["a 16-byte zero-filled slot 0", [[META_KEYS[0], new Uint8Array(16)]]],
    ["a full zero-filled slot 0", [[META_KEYS[0], new Uint8Array(BLOCK_SIZE)]]],
    ["a torn 4,095-byte slot 1", [[META_KEYS[1], new Uint8Array(4095)]]],
    ["a slot 1 that holds no bytes", [[META_KEYS[1], "not a block"]]],
    ["a slot 0 that stores undefined", [[META_KEYS[0], undefined]]],
  ];
  for (const [label, stored] of damaged) {
    test(`${label} beside an absent slot is refused, never formatted`, async () => {
      await (await openDisk()).close();
      // Every root publish runs under a claimed epoch, so a damaged volume still has its record.
      await writeRecords([[EPOCH_KEY, { schema: 1, epoch: 1 }], ...stored]);
      const before = await records();
      const disk = await openDisk();
      await expectCorrupt(DiskfsDriver.open(disk, { formatIfEmpty: true }), "CORRUPT_DISK");
      await disk.close();
      expect(await records()).toEqual(before);
    });
  }

  test("a damaged slot beside a valid one keeps the volume and its UUID", async () => {
    const [formatted] = await volumeHistory(0);
    const slots = slotsOf(formatted!);
    const { uuid } = newest(slots);
    await writeRecords([[META_KEYS[1 - newestSlot(slots)]!, undefined]]);
    const driver = await DiskfsDriver.open(await openDisk(), { formatIfEmpty: true });
    expect(driver.uuid).toEqual(uuid);
    await driver.release();
  });

  test("a future-format volume is refused without advancing the epoch", async () => {
    const [formatted] = await volumeHistory(0);
    const future = slotsOf(formatted!).flatMap((slot, i) => {
      const envelope = decodeStored(slot);
      if (!envelope) return [];
      const bytes = encodeSuperblockSlot({ ...envelope, majorVersion: FORMAT_MAJOR_V1 + 1 });
      return [[META_KEYS[i]!, bytes] as const];
    });
    await writeRecords(future);
    const before = await records();
    const disk = await openDisk();
    await expectCorrupt(DiskfsDriver.open(disk, { formatIfEmpty: true }), "UNSUPPORTED_FORMAT");
    await disk.close();
    expect(await records()).toEqual(before);
    expect(await epoch()).toEqual({ schema: 1, epoch: 1 });
  });

  /** Mount through the real open path, closing the disk when diskfs refuses the volume. */
  async function mount(options: { readonly create?: boolean } = {}): Promise<DiskfsDriver> {
    const disk = await openDisk(options);
    try {
      return await DiskfsDriver.open(disk, { formatIfEmpty: options.create ?? true });
    } catch (error) {
      await disk.close();
      throw error;
    }
  }

  const FUTURE_CONTROL = { schema: 2, epoch: 1 };

  test("a newer control schema over an intact volume is refused, writing nothing", async () => {
    await volumeHistory(0);
    await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]]);
    const before = await records();
    await expectCorrupt(mount(), "UNSUPPORTED_FORMAT");
    await expectCorrupt(mount({ create: false }), "UNSUPPORTED_FORMAT");
    expect(await records()).toEqual(before);
  });

  test("a newer control schema never hides a missing root block", async () => {
    const [formatted] = await volumeHistory(0);
    await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]], [newestRootKey(slotsOf(formatted!))]);
    const before = await records();
    await expectCorrupt(mount(), "CORRUPT_DISK");
    await expectCorrupt(mount({ create: false }), "CORRUPT_DISK");
    expect(await records()).toEqual(before);
  });

  test("a newer control schema never hides a damaged superblock slot", async () => {
    await volumeHistory(0);
    await writeRecords([
      [EPOCH_KEY, FUTURE_CONTROL],
      [META_KEYS[0], new Uint8Array(16)],
      [META_KEYS[1], new Uint8Array(16)],
    ]);
    const before = await records();
    await expectCorrupt(mount(), "CORRUPT_DISK");
    expect(await records()).toEqual(before);
  });

  /** A formatted volume whose newest slot is superseded by a valid DELETING slot. */
  async function deletingVolume(): Promise<void> {
    const [formatted] = await volumeHistory(0);
    const slots = slotsOf(formatted!);
    const envelope = newest(slots);
    const deleting = encodeSuperblockSlot({
      ...envelope,
      commitSequence: envelope.commitSequence + 1n,
      lifecycle: LifecycleState.DELETING,
      rootRef: { pbn: 0n, incarnation: 0n, crc: 0 },
    });
    await writeRecords([[META_KEYS[1 - newestSlot(slots)]!, deleting]]);
  }

  test("a deleting volume under a newer control schema is unsupported, not deleted", async () => {
    await deletingVolume();
    await expectCorrupt(mount(), "DELETED_WORKSPACE");
    await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]]);
    const before = await records();
    await expectCorrupt(mount(), "UNSUPPORTED_FORMAT");
    await expectCorrupt(mount({ create: false }), "UNSUPPORTED_FORMAT");
    expect(await records()).toEqual(before);
  });

  test("a newer control schema never hides blocks that lost both slots", async () => {
    await volumeHistory(1);
    await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]], META_KEYS);
    const before = await records();
    expect(before.some(([key]) => (key as unknown[])[0] === "block")).toBe(true);
    await expectCorrupt(mount(), "CORRUPT_DISK");
    await expectCorrupt(mount({ create: false }), "CORRUPT_DISK");
    expect(await records()).toEqual(before);
  });

  /** Keys a slot reader must never take for a superblock slot. */
  const strayKeys: readonly (readonly [string, IDBValidKey])[] = [
    ["between the slots", ["meta", 0.5]],
    ["extending slot 0", ["meta", 0, "stray"]],
  ];
  for (const [label, stray] of strayKeys) {
    test(`a newer control schema never hides a superblock at a key ${label}`, async () => {
      const [formatted] = await volumeHistory(1);
      const slots = slotsOf(formatted!);
      await writeRecords(
        [
          [EPOCH_KEY, FUTURE_CONTROL],
          [stray, slots[newestSlot(slots)]!],
        ],
        META_KEYS,
      );
      const before = await records();
      await expectCorrupt(mount(), "CORRUPT_DISK");
      expect(await records()).toEqual(before);
    });
  }

  test("a newer control schema never hides a root of another version", async () => {
    const [formatted] = await volumeHistory(0);
    const slots = slotsOf(formatted!);
    const envelope = newest(slots);
    const rootKey = newestRootKey(slots);
    const root = new Uint8Array(
      formatted!.find(([key]) => sameKey(key, rootKey))![1] as Uint8Array,
    );
    const view = new DataView(root.buffer);
    view.setUint32(4, 2, true);
    const crc = crc32(root, 0, BLOCK_SIZE - 4);
    view.setUint32(BLOCK_SIZE - 4, crc, true);
    const slot = encodeSuperblockSlot({ ...envelope, rootRef: { ...envelope.rootRef, crc } });
    await writeRecords([
      [rootKey, root],
      [META_KEYS[newestSlot(slots)]!, slot],
    ]);
    await expectCorrupt(mount(), "CORRUPT_DISK");
    await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]]);
    const before = await records();
    await expectCorrupt(mount(), "CORRUPT_DISK");
    expect(await records()).toEqual(before);
  });

  /** `disk`, running `between` once, right after its first volume head read. */
  function afterFirstHeadRead(disk: ExtentDisk, between: () => Promise<void>): ExtentDisk {
    let pending: (() => Promise<void>) | undefined = between;
    const readVolumeHead = async (select: SelectVolumeRoot) => {
      const head = await disk.readVolumeHead(select);
      const run = pending;
      pending = undefined;
      await run?.();
      return head;
    };
    return new Proxy(disk, {
      get(target, key) {
        if (key === "readVolumeHead") return readVolumeHead;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  test("a control schema written after the open is read with the slots it governs", async () => {
    await deletingVolume();
    const disk = await openDisk();
    await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]]);
    const before = await records();
    await expectCorrupt(DiskfsDriver.open(disk, { formatIfEmpty: true }), "UNSUPPORTED_FORMAT");
    await disk.close();
    expect(await records()).toEqual(before);
  });

  /** Mount `disk`, running `between` right after its first volume head read. */
  async function mountRacing(disk: ExtentDisk, between: () => Promise<void>): Promise<unknown> {
    const racing = afterFirstHeadRead(disk, between);
    const error = await DiskfsDriver.open(racing, { formatIfEmpty: true }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    await disk.close();
    return error;
  }

  test("a control schema written before the claim is validated again under the lock", async () => {
    await volumeHistory(1);
    // A newer schema over an intact volume: the second look reports it.
    const intact = await mountRacing(await openDisk(), () =>
      writeRecords([[EPOCH_KEY, FUTURE_CONTROL]]),
    );
    expect(intact).toBeInstanceOf(CorruptDiskError);
    expect((intact as CorruptDiskError).code).toBe("UNSUPPORTED_FORMAT");
    // A newer schema over slots removed with it: the second look finds the damage.
    await writeRecords([[EPOCH_KEY, { schema: 1, epoch: 2 }]]);
    const damaged = await mountRacing(await openDisk(), () =>
      writeRecords([[EPOCH_KEY, FUTURE_CONTROL]], META_KEYS),
    );
    expect(damaged).toBeInstanceOf(CorruptDiskError);
    expect((damaged as CorruptDiskError).code).toBe("CORRUPT_DISK");
    expect(await epoch()).toEqual(FUTURE_CONTROL);
  });

  test("a mount cancelled as the control schema changes is not retried", async () => {
    await volumeHistory(1);
    const controller = new AbortController();
    const reason = new VfsErrnoError(Errno.ECANCELED, "mount cancelled");
    const error = await mountRacing(await openDisk({ signal: controller.signal }), async () => {
      await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]]);
      controller.abort(reason);
    });
    expect(error).toBe(reason);
    expect(await epoch()).toEqual(FUTURE_CONTROL);
  });

  test("an empty store under a newer control schema keeps its refusals", async () => {
    await (await openDisk()).close();
    await writeRecords([[EPOCH_KEY, FUTURE_CONTROL]]);
    const before = await records();
    await expectCorrupt(mount(), "UNSUPPORTED_FORMAT");
    await expectCorrupt(mount({ create: false }), "CORRUPT_DISK");
    expect(await records()).toEqual(before);
  });

  /**
   * Volumes with a slot key and no control record: the setup leaves a claimable volume, and the
   * damage then removes the record and leaves the slot.
   */
  const lostControl: readonly (readonly [string, () => Promise<unknown>, DiskRecords])[] = [
    ["a formatted volume", () => volumeHistory(1), []],
    [
      "a lone slot that stores undefined",
      async () => (await openDisk()).close(),
      [[META_KEYS[0], undefined]],
    ],
  ];
  for (const [label, setup, damage] of lostControl) {
    test(`${label} without its control record is refused at open`, async () => {
      await setup();
      await writeRecords(damage, [EPOCH_KEY]);
      const before = await records();
      await expectCorrupt(openDisk(), "CORRUPT_DISK");
      await expectCorrupt(openDisk({ create: false }), "CORRUPT_DISK");
      expect(await records()).toEqual(before);
    });

    test(`${label} losing its control record before the claim fails it, writing nothing`, async () => {
      await setup();
      const disk = await openDisk();
      await writeRecords(damage, [EPOCH_KEY]);
      const before = await records();
      await expectCorrupt(disk.claimOwnership(), "CORRUPT_DISK");
      await disk.close();
      expect(await records()).toEqual(before);
    });
  }

  // A valid superblock left only at a longer key, which no slot read takes, with or without the
  // blocks: any record without a control record or slots is a lost volume, never an empty one.
  test.each([
    ["with its blocks", false],
    ["alone", true],
  ] as const)(
    "a stray superblock %s and no control record or slots is refused, never formatted",
    async (_what, alone) => {
      const [formatted] = await volumeHistory(1);
      const slots = slotsOf(formatted!);
      const others = alone ? (await records()).map(([key]) => key) : [EPOCH_KEY, ...META_KEYS];
      const damage = () =>
        writeRecords([[["meta", 0, "stray"], slots[newestSlot(slots)]!]], others);
      const claiming = await openDisk();
      await damage();
      const before = await records();
      expect(before.map(([key]) => key).some((key) => sameKey(key, EPOCH_KEY))).toBe(false);
      expect(before.length > 1).toBe(!alone);
      await expectCorrupt(claiming.claimOwnership(), "CORRUPT_DISK");
      await claiming.close();
      expect(await records()).toEqual(before);
      for (const create of [true, false]) {
        const error = await openDisk({ create }).then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(CorruptDiskError);
        expect((error as CorruptDiskError).message).toContain(
          "has a record but no ownership control record or superblock slots",
        );
        await expectCorrupt(mount({ create }), "CORRUPT_DISK");
      }
      expect(await records()).toEqual(before);
    },
  );

  test("a volume with both slots absent formats and claims epoch 1", async () => {
    const driver = await DiskfsDriver.open(await openDisk(), { formatIfEmpty: true });
    await driver.release();
    expect(await epoch()).toEqual({ schema: 1, epoch: 1 });
    const reopened = await DiskfsDriver.open(await openDisk({ create: false }));
    expect(reopened.uuid).toEqual(driver.uuid);
    await reopened.release();
    expect(await epoch()).toEqual({ schema: 1, epoch: 2 });
  });

  test("a commit and collection during validation never split the volume head", async () => {
    const history = await volumeHistory(2);
    // Rewind to a state whose next commit rewrites slot 0, so reading the slots in separate
    // transactions would see the older head and then find its root block collected.
    const index = history.findIndex((state, i) => i > 0 && newestSlot(slotsOf(state)) === 0);
    expect(index).toBeGreaterThan(0);
    const older = history[index - 1]!;
    const newer = history[index]!;
    const db = await rawDatabase();
    try {
      await applyDiskRecords(db, older);
      const disk = await openDisk({ create: false });
      const opening = DiskfsDriver.open(disk, { autoGc: false });
      // The earlier owner commits the newer head and collects the older root block.
      const committing = applyDiskRecords(db, newer, [newestRootKey(slotsOf(older))]);
      const driver = await opening;
      await committing;
      expect(driver.currentCommitSequence).toBe(newest(slotsOf(newer)).commitSequence);
      await driver.release();
    } finally {
      db.close();
    }
  });

  test("cancelling the mount while its claim is pending keeps the epoch", async () => {
    await volumeHistory(0);
    const cancel = new AbortController();
    const disk = await openDisk({ create: false, signal: cancel.signal });
    const claim = disk.claimOwnership();
    cancel.abort(new VfsErrnoError(Errno.ECANCELED, "mount cancelled"));
    const error = await claim.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect((error as VfsErrnoError).errno).toBe(Errno.ECANCELED);
    expect(await epoch()).toEqual({ schema: 1, epoch: 1 });
    const writing = disk.write({ extent: 0, block: 0 }, new Uint8Array(BLOCK_SIZE));
    expect(((await writing.catch((reason: unknown) => reason)) as VfsErrnoError).errno).toBe(
      Errno.ESTALE,
    );
    await disk.close();
  });
});

describe("IndexedDB superblock slot images", () => {
  test("only an absent slot reads as empty", () => {
    expect(metaSlotImage(undefined).every((byte) => byte === 0)).toBe(true);
    const stored = [
      undefined,
      new Uint8Array(16),
      new Uint8Array(BLOCK_SIZE),
      new ArrayBuffer(8),
      0,
    ];
    for (const value of stored) {
      expect(metaSlotImage({ value }).every((byte) => byte === 0xff)).toBe(true);
    }
  });

  test("a stored full slot reads back unchanged", async () => {
    const { history } = await memoryHistory(0);
    const slot = history[0]![newestSlot(history[0]!)];
    expect(metaSlotImage({ value: slot.buffer.slice(0) })).toEqual(new Uint8Array(slot));
  });
});
