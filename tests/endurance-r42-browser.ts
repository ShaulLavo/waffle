import { withEnduranceCleanup, type EnduranceCleanup } from "./endurance-r42-cleanup.js";
export { formatEnduranceFailure } from "./endurance-r42-cleanup.js";
import { FilesystemClient } from "../fs/client.js";
import { FilesystemService } from "../fs/service.js";
import { PersistentBackend } from "../fs/persistent.js";
import { createWorkspaceVfs } from "../fs/workspace.js";
import { OpfsStorage } from "../fs/opfs.js";
import { createFilesystemConnection, FilesystemError } from "../fs/protocol.js";
import type { PayloadRetention, StorageBackend, PersistenceBatch } from "../fs/storage.js";
import {
  counter,
  checkEnduranceSample,
  enduranceR42,
  requireEndurance as check,
  runEnduranceWindow,
  type EnduranceEvent,
} from "./endurance-r42-contract.js";

type HoldKind = "persist" | "flush";
export class HeldNativeStorage implements StorageBackend {
  private hold?: {
    kind: HoldKind;
    entered: ReturnType<typeof Promise.withResolvers<void>>;
    release: ReturnType<typeof Promise.withResolvers<void>>;
  };
  closed = false;
  private closing?: Promise<void>;
  constructor(readonly native: OpfsStorage) {}
  reserveIdentity: StorageBackend["reserveIdentity"] = (workspace) =>
    this.native.reserveIdentity(workspace);
  load: StorageBackend["load"] = () => this.native.load();
  read: StorageBackend["read"] = (key) => this.native.read(key);
  readRange: StorageBackend["readRange"] = (key, range) => this.native.readRange(key, range);
  retainPayload: StorageBackend["retainPayload"] = (key, size, metadata) =>
    this.native.retainPayload(key, size, metadata);
  holdNext(kind: HoldKind) {
    check(!this.hold, "storage hold already owned");
    this.hold = {
      kind,
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    return this.hold;
  }
  release() {
    this.hold?.release.resolve();
    this.hold = undefined;
  }
  private async wait(kind: HoldKind) {
    const hold = this.hold;
    if (hold?.kind !== kind) return;
    hold.entered.resolve();
    await hold.release.promise;
  }
  async persist(batch: PersistenceBatch) {
    await this.wait("persist");
    await this.native.persist(batch);
  }
  async flush(keys?: readonly string[]) {
    await this.wait("flush");
    await this.native.flush(keys);
  }
  close(): Promise<void> {
    return (this.closing ??= this.native.close().then(() => {
      this.closed = true;
    }));
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const bytes = (length: number, cycle: number, phase: number) =>
  Uint8Array.from({ length }, (_, i) => (cycle * 19 + phase * 31 + i * 7) & 255);
function sameBytes(actual: Uint8Array, expected: Uint8Array) {
  check(
    actual.length === expected.length && actual.every((byte, index) => byte === expected[index]),
    "payload bytes differ",
  );
}
function sameSnapshot(
  backend: PersistentBackend,
  handle: number,
  before: NonNullable<ReturnType<PersistentBackend["shared"]["snapshot"]>>,
) {
  const actual = backend.shared.snapshot(handle);
  check(actual, "missing snapshot");
  sameBytes(actual.data, before.data);
  check(
    Object.entries(before.stat).every(([key, value]) =>
      Object.is(Reflect.get(actual.stat, key), value),
    ),
    "rejected mutation changed stat",
  );
}
async function rejected(work: Promise<unknown>, errno: number) {
  const result = await work.then(
    () => undefined,
    (error: unknown) => error,
  );
  check(
    result instanceof FilesystemError && result.errno === errno,
    `expected errno ${errno}, got ${String(result)}`,
  );
}
async function holdUntil(deadline: number) {
  while (performance.now() < deadline)
    await sleep(Math.max(1, Math.ceil(deadline - performance.now())));
}
async function waitFor(test: () => boolean, phase: string) {
  const end = performance.now() + 2000;
  while (!test() && performance.now() < end) await sleep(2);
  check(test(), `${phase} did not reach its expected state`);
}
async function currentPayload(
  storage: HeldNativeStorage,
  handle: number,
  backend: PersistentBackend,
) {
  const index = await storage.load();
  const ino = backend.shared.stat(handle)?.ino;
  const node = index?.nodes.find((node) => node.ino === ino);
  check(node?.data && index, "committed payload missing");
  return { key: node.data, size: node.size, generation: index.generation };
}

export class MixedCell {
  readonly pair = createFilesystemConnection(undefined, { workspace: true });
  readonly service: FilesystemService;
  readonly client: FilesystemClient;
  readonly workspace: ReturnType<typeof createWorkspaceVfs>;
  readonly work: Promise<unknown>[] = [];
  private baselineOwnership: number[] = [];
  retention?: PayloadRetention;
  private closing?: Promise<void>;
  handle = 0;
  constructor(
    readonly backend: PersistentBackend,
    readonly storage: HeldNativeStorage,
    readonly emit: (event: EnduranceEvent) => void,
  ) {
    this.service = new FilesystemService(backend);
    this.service.connect(this.pair.server);
    this.client = new FilesystemClient(this.pair.client);
    this.workspace = createWorkspaceVfs(this.client);
  }
  own<T>(work: Promise<T>) {
    this.work.push(work.catch(() => {}));
    return work;
  }
  sample(cycle: number, phase: string, idle = false) {
    const value = {
      checkpoint: this.backend.checkpointPressure(),
      dirty: this.backend.dirtyPressure(),
      service: this.service.resources(),
      storage: this.storage.native.resources(),
    };
    this.emit({ kind: "sample", cycle, phase, value });
    checkEnduranceSample(value, idle);
    return value;
  }
  async initialize() {
    await this.client.asyncCall("writeFile", ["/file"], bytes(4096, 0, 0));
    const directory = await this.client.asyncCall("preopen", ["/"]);
    this.handle = (await this.client.asyncCall("resolve", [directory, "file"])).node;
    this.client.retain(this.handle);
    await this.backend.checkpoint(true);
    const read = await this.workspace.read("/file", { offset: 0, length: 0 });
    check(read.kind === "ok", "workspace reader initialization failed");
    this.baselineOwnership = this.ownership();
    this.sample(-1, "baseline", true);
  }
  private ownership() {
    const service = this.service.resources();
    return [
      this.backend.shared.registeredHandles().length,
      this.backend.shared.resources().usedBytes,
      counter(service, "clients"),
      counter(service, "retained"),
      counter(service, "workspaceCursors"),
      counter(service, "readerMetadataBytes"),
      counter(service, "readerSeedBytes"),
    ];
  }
  async cancelProducer(cycle: number) {
    const request = this.client.submit("append", [this.handle], new Uint8Array([253]));
    const outcome = this.own(rejected(request.value(), 11));
    try {
      await waitFor(() => this.backend.dirtyPressure().waiters === 1, "producer waiter");
      this.sample(cycle, "waiting");
      request.cancel();
      await outcome;
      await waitFor(() => this.backend.dirtyPressure().waiters === 0, "cancelled waiter return");
    } finally {
      request.cancel();
      request.release();
    }
  }
  rejectGrowth(before: NonNullable<ReturnType<PersistentBackend["shared"]["snapshot"]>>) {
    check(
      this.client.tryAppend(this.handle, [new Uint8Array([251])]) === -6,
      "direct append did not return EAGAIN",
    );
    let failure: unknown;
    try {
      this.backend.execute("write", [this.handle, 8192], new Uint8Array([252]));
    } catch (error) {
      failure = error;
    }
    check(
      failure instanceof FilesystemError && failure.errno === 6,
      "host growth did not return EAGAIN",
    );
    sameSnapshot(this.backend, this.handle, before);
  }
  async verifyRanges(oldKey: string, cycle: number) {
    const range = enduranceR42.range;
    sameBytes(
      await this.storage.readRange(oldKey, range),
      bytes(4096, cycle, 0).slice(range.offset, range.offset + range.length),
    );
    const current = await currentPayload(this.storage, this.handle, this.backend);
    sameBytes(
      await this.storage.readRange(current.key, range),
      bytes(8192, cycle, 2).slice(range.offset, range.offset + range.length),
    );
    sameBytes(
      await this.storage.readRange(current.key, { offset: 8190, length: 257 }),
      bytes(8192, cycle, 2).slice(8190),
    );
    const controller = new AbortController();
    const reason = `cancelled-range-${cycle}`;
    controller.abort(reason);
    const result = await this.storage
      .readRange(current.key, { ...range, signal: controller.signal })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    check(result === reason, "range cancellation reason changed");
  }
  async cycle(cycle: number) {
    await this.client.asyncCall("resize", [this.handle, 4096, true]);
    await this.client.asyncCall("write", [this.handle, 0], bytes(4096, cycle, 0));
    await this.backend.checkpoint(true);
    const old = await currentPayload(this.storage, this.handle, this.backend);
    this.retention = this.storage.retainPayload(old.key, old.size);
    try {
      await this.pressured(cycle, old.key);
    } finally {
      this.storage.release();
      this.retention.release();
      this.retention = undefined;
    }
    await this.client.asyncCall("setMtime", [this.handle, cycle + 100]);
    await this.backend.checkpoint(true);
    await sleep(0);
    const idle = this.sample(cycle, "idle", true);
    check(
      this.ownership().every((value, index) => value === this.baselineOwnership[index]),
      "service or shared ownership grew",
    );
    check(counter(idle.storage, "readerStorageBytes") === 0, "released old version not reclaimed");
    check(counter(idle.storage, "readerStorageMetadataBytes") === 0, "retained metadata leak");
    check(counter(idle.storage, "readerStorageDebt") === 0, "retained payload debt leak");
    sameBytes(this.backend.shared.snapshot(this.handle)!.data, bytes(8192, cycle, 2));
  }
  private async pressured(cycle: number, oldKey: string) {
    check(
      this.client.tryWrite(this.handle, [bytes(4096, cycle, 1)], 0) === 4096,
      "first direct write rejected",
    );
    const kind = cycle % 2 === 0 ? "persist" : "flush";
    const gate = this.storage.holdNext(kind);
    const cancelled = new AbortController();
    const first = this.own(
      rejected(this.backend.checkpoint(true, this.handle, cancelled.signal), 11),
    );
    await gate.entered.promise;
    const heldAt = performance.now();
    check(
      this.client.tryWrite(this.handle, [bytes(8192, cycle, 2)], 0) === 8192,
      "replacement direct write rejected",
    );
    const before = this.backend.shared.snapshot(this.handle);
    check(before, "snapshot missing under pressure");
    this.rejectGrowth(before);
    await this.cancelProducer(cycle);
    sameSnapshot(this.backend, this.handle, before);
    const second = this.own(this.backend.checkpoint(true, this.handle));
    await rejected(this.backend.checkpoint(true, this.handle), 6);
    cancelled.abort(new FilesystemError(11, "cancelled checkpoint observer"));
    await first;
    const held = this.sample(cycle, "held");
    check(held.checkpoint.pendingOperations === 2, "cancelled observer freed underlying ownership");
    const inFlight = kind === "persist" ? 1 : 2;
    check(
      held.checkpoint.inFlightOperations === inFlight &&
        held.checkpoint.queuedOperations === 2 - inFlight,
      "held persistence/flush queue split differs",
    );
    check(
      held.checkpoint.pendingBytes === 24576 && held.dirty.immutableCopyBytes === 24576,
      "held immutable copy reservation differs",
    );
    sameBytes(
      await this.storage.readRange(oldKey, enduranceR42.range),
      bytes(4096, cycle, 0).slice(17, 274),
    );
    await holdUntil(heldAt + enduranceR42.holdMs);
    check(performance.now() - heldAt >= enduranceR42.holdMs, "storage hold too short");
    this.storage.release();
    await second;
    await this.backend.flush(this.handle);
    sameSnapshot(this.backend, this.handle, before);
    await this.verifyRanges(oldKey, cycle);
    const read = await this.workspace.read("/file", enduranceR42.range);
    check(read.kind === "ok", "service range failed");
    sameBytes(read.value.bytes, bytes(8192, cycle, 2).slice(17, 274));
  }
  close(): Promise<void> {
    return (this.closing ??= withEnduranceCleanup(
      async () => {},
      (failures) => this.closeResources(failures),
    ));
  }
  private async closeResources(failures: EnduranceCleanup) {
    await failures.attempt(() => this.storage.release());
    await failures.attempt(() => this.retention?.release());
    await failures.attempt(() => this.workspace.close());
    await failures.attempt(() => this.client.dispose());
    const drained = await failures.attempt(() => this.service.drainForOwner());
    const outcomes = await Promise.allSettled(this.work);
    for (const outcome of outcomes)
      if (outcome.status === "rejected") failures.record(outcome.reason);
    if (drained) {
      // Backend close joins actual admitted work even when persistence rejects.
      await failures.attempt(() => this.backend.close());
      await failures.attempt(() => this.storage.close());
    }
    await failures.attempt(() => this.service.dispose());
    await failures.attempt(() => this.backend.dispose());
    await failures.attempt(() => this.pair.client.port.close());
    await failures.attempt(() => this.pair.server.port.close());
  }
}

function encoded(value: string) {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
async function lockFree(name: string) {
  const lockName = `bun-wasm:filesystem:${name}`;
  const snapshot = await navigator.locks.query();
  check(
    !snapshot.held?.some((lock) => lock.name === lockName),
    "workspace lock retained after close",
  );
  check(
    !snapshot.pending?.some((lock) => lock.name === lockName),
    "workspace lock request retained",
  );
  await navigator.locks.request(lockName, { ifAvailable: true }, (lock) =>
    check(lock !== null, "native workspace lock unavailable"),
  );
}
async function reopen(name: string, owners: HeldNativeStorage[]) {
  const storage = new HeldNativeStorage(
    await OpfsStorage.open(name, { createConcurrency: 1, handleCacheSize: 2 }),
  );
  owners.push(storage);
  let backend: PersistentBackend | undefined;
  return withEnduranceCleanup(
    async () => {
      backend = await PersistentBackend.open(storage, { intervalMs: 0 });
      await backend.prepare("readFile", ["/file"]);
      const data = backend.execute("readFile", ["/file"], new Uint8Array());
      check(data instanceof Uint8Array, "reopen read did not return bytes");
      sameBytes(data, bytes(8192, 23, 2));
      const index = await storage.load();
      check(index, "reopen generation missing");
      return index.generation;
    },
    async (failures) => {
      await failures.attempt(() => backend?.close());
      await failures.attempt(() => storage.close());
      await failures.attempt(() => backend?.dispose());
    },
  );
}
export async function removeWorkspace(
  root: FileSystemDirectoryHandle,
  name: string,
  owners: readonly HeldNativeStorage[],
  emit: (event: EnduranceEvent) => void,
) {
  check(
    owners.every((owner) => owner.closed),
    "owned native storage close unconfirmed; workspace retained",
  );
  await root.removeEntry(`bun-wasm-${encoded(name)}`, { recursive: true });
  let absent = false;
  try {
    await root.getDirectoryHandle(`bun-wasm-${encoded(name)}`);
  } catch (error) {
    absent = error instanceof DOMException && error.name === "NotFoundError";
  }
  check(absent, "owned OPFS workspace not removed");
  await lockFree(name);
  emit({
    kind: "cleanup",
    workspace: name,
    value: {
      removed: absent,
      locksFree: true,
      storageClosed: owners.every((owner) => owner.closed),
    },
  });
}
export async function runMixedEndurance(emit: (event: EnduranceEvent) => void) {
  const root = await navigator.storage.getDirectory();
  const name = `endurance-r42-${crypto.randomUUID()}`;
  let storage: HeldNativeStorage | undefined;
  let cell: MixedCell | undefined;
  const owners: HeldNativeStorage[] = [];
  return withEnduranceCleanup(
    async () => {
      storage = new HeldNativeStorage(
        await OpfsStorage.open(name, { createConcurrency: 1, handleCacheSize: 2 }),
      );
      owners.push(storage);
      const backend = await PersistentBackend.open(storage, {
        intervalMs: 0,
        checkpointLimits: enduranceR42.checkpointLimits,
        dirtyLimits: enduranceR42.dirtyLimits,
      });
      cell = new MixedCell(backend, storage, emit);
      await cell.initialize();
      await runEnduranceWindow((index) => cell!.cycle(index), emit);
      await cell.close();
      check(storage.closed, "original native storage did not close");
      const resources = storage.native.resources();
      check(counter(resources, "opfsHandles") === 0, "original native handles retained");
      await lockFree(name);
      const generation = await reopen(name, owners);
      await lockFree(name);
      return { cycles: 24, generation, aggregateEnforced: false, fullW9: false, resources };
    },
    async (failures) => {
      await failures.attempt(() => storage?.release());
      await failures.attempt(() => (cell ? cell.close() : storage?.close()));
      await failures.attempt(() => removeWorkspace(root, name, owners, emit));
    },
  );
}
