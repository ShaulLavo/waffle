import { withStorageCleanup, type StorageAllocationHooks } from "./storage-allocation.js";
import { LEGACY_OPFS_FORMAT, OPFS_FORMAT } from "../fs/vfs-format.js";
import { opfsQualificationCases } from "./opfs-qualification-browser.js";
import { OpfsStorage, type OpfsStorageOptions } from "../fs/opfs.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
} from "../fs/storage/namespace-budget.js";
import {
  encodeRecord,
  encodeSnapshot,
  type PersistenceBatch,
  type PersistedNode,
} from "../fs/storage.js";
import { VfsError } from "../fs/vfs.js";
import { projectLegacyPath } from "../core/path-bytes.js";
import { workspacePublication } from "../fs/workspace/workspace-protocol.js";
import { storedTimes } from "./fixtures/file-times.js";
import { oldFormatRecord, startFreshCase } from "./fixtures/workspace-recovery.js";
import {
  assert,
  batch,
  bytes,
  rejects,
  runtimeStartupCase,
  runtimeVfsCase,
  runtimeInvalidStorageCase,
  storageContractCases,
  type BrowserStorageTest,
} from "./indexeddb-storage-browser.js";

type SyncAccess = {
  getSize(): number;
  read(buffer: Uint8Array, options?: { at?: number }): number;
  write(buffer: Uint8Array, options?: { at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};
type SyncFactory = (this: FileSystemFileHandle) => Promise<SyncAccess>;
type SyncPrototype = FileSystemFileHandle & { createSyncAccessHandle: SyncFactory };
interface HandleCounts {
  active: number;
  peak: number;
  opened: number;
  attempts: number;
}

/** Instrument the actual browser API, not resources(), so a fallback cannot hide leaked handles. */
async function withSyncHandles<T>(
  run: (counts: HandleCounts) => Promise<T>,
  before?: (file: FileSystemFileHandle) => void,
  wrap?: (file: FileSystemFileHandle, access: SyncAccess) => SyncAccess,
): Promise<T> {
  const prototype = FileSystemFileHandle.prototype as SyncPrototype;
  const original = prototype.createSyncAccessHandle;
  assert(typeof original === "function", "OPFS sync-access tests must run in a dedicated worker");
  const counts: HandleCounts = { active: 0, peak: 0, opened: 0, attempts: 0 };
  prototype.createSyncAccessHandle = async function () {
    counts.attempts++;
    before?.(this);
    const access = await original.call(this);
    counts.active++;
    counts.opened++;
    counts.peak = Math.max(counts.peak, counts.active);
    const wrapped = wrap?.(this, access) ?? access;
    let closed = false;
    return new Proxy(wrapped, {
      get(target, key) {
        if (key === "close")
          return () => {
            if (closed) return;
            target.close();
            closed = true;
            counts.active--;
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  try {
    return await run(counts);
  } finally {
    prototype.createSyncAccessHandle = original;
  }
}

function replaceWrite(access: SyncAccess, write: SyncAccess["write"]): SyncAccess {
  return new Proxy(access, {
    get(target, key) {
      if (key === "write") return write;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function rejectsCode(action: Promise<unknown>, code: string): Promise<void> {
  try {
    await action;
  } catch (error) {
    assert((error as { code?: string }).code === code, `Expected ${code}, got ${String(error)}`);
    return;
  }
  throw new Error(`Expected rejection with code ${code}`);
}

async function assertChurnReads(storage: Pick<OpfsStorage, "read">, count: number) {
  for (let read = 0; read < count * 2; read++) {
    const index = read % count;
    const value = await storage.read(`file:${index + 2}`);
    assert(value.length === 1 && value[0] === (index & 255), "payload bytes survive cache churn");
  }
}

function manyFiles(count: number): PersistenceBatch {
  const children: [string, number][] = [];
  const upserts: PersistedNode[] = [{ ino: 1, kind: "dir", ...storedTimes(1), size: 0, children }];
  const data = new Map<string, Uint8Array>();
  for (let index = 0; index < count; index++) {
    const ino = index + 2,
      key = `file:${ino}`;
    children.push([`file${index}`, ino]);
    upserts.push({ ino, kind: "file", ...storedTimes(1), size: 1, data: key });
    data.set(key, new Uint8Array([index & 255]));
  }
  return { generation: 1, root: 1, upserts, removes: [], data };
}

type Directory = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemFileHandle | FileSystemDirectoryHandle]>;
};
function encodedTestName(value: string): string {
  // These raw-layout tests use ASCII names/keys only; production also handles arbitrary Unicode.
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
async function workspaceDirectory(name: string): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(`bun-wasm-${encodedTestName(name)}`);
}
async function metadataDirectory(name: string): Promise<Directory> {
  return (await (await workspaceDirectory(name)).getDirectoryHandle("metadata")) as Directory;
}
async function writeRaw(handle: FileSystemFileHandle, contents: Uint8Array): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(contents as Uint8Array<ArrayBuffer>);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

/** Rewrites every saved snapshot into the record shape Waffle wrote before nanosecond times. */
async function ageOpfsStore(name: string): Promise<void> {
  const metadata = await metadataDirectory(name);
  let aged = 0;
  for await (const [entry, handle] of metadata.entries()) {
    if (handle.kind !== "file" || !entry.startsWith("snapshot-")) continue;
    const text = await (await (handle as FileSystemFileHandle).getFile()).text();
    if (!text) continue;
    const record = await oldFormatRecord(JSON.parse(text));
    await writeRaw(handle as FileSystemFileHandle, bytes(JSON.stringify(record)));
    aged++;
  }
  assert(aged > 0, "the saved workspace has a snapshot to age");
}

interface OpfsCase {
  label: string;
  run(name: string, open: (options?: OpfsStorageOptions) => Promise<OpfsStorage>): Promise<void>;
}

function focusedCases(filesystemWorkerURL?: string | URL): OpfsCase[] {
  return [
    {
      label: "contested OPFS opens wait, then read saved data after ownership",
      async run(workspaceName, open) {
        const owner = await open();
        await owner.persist(batch(1, "durable marker"));
        await owner.flush();
        const stages: string[] = [];
        let reportWaiting!: () => void;
        const reported = new Promise<void>((resolve) => {
          reportWaiting = resolve;
        });
        const waiting = open({
          onWaiting: reportWaiting,
          onStartupStage(stage) {
            stages.push(stage);
          },
        });
        await reported;
        let settled = false;
        void waiting.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        const snapshot = await navigator.locks.query();
        assert(
          snapshot.pending?.filter((lock) => lock.name === `bun-wasm:filesystem:${workspaceName}`)
            .length === 1,
          "contested open did not queue its lock",
        );
        assert(!settled, "contested open acquired before the owner released its lock");
        await owner.close();
        const next = await waiting;
        try {
          assert(
            stages.includes("filesystem-lock-acquired"),
            `waiter did not acquire after release: ${JSON.stringify(stages)}`,
          );
          assert(
            (await next.load())?.generation === 1,
            "waiter did not recover the saved generation",
          );
          assert(
            new TextDecoder().decode(await next.read("file:1")) === "durable marker",
            "waiter did not recover saved bytes",
          );
        } finally {
          await next.close();
        }
      },
    },
    {
      label: "cancelling a waiting OPFS open aborts its queued lock",
      async run(_name, open) {
        const owner = await open();
        const controller = new AbortController();
        let reportWaiting!: () => void;
        const reported = new Promise<void>((resolve) => {
          reportWaiting = resolve;
        });
        const waiting = open({ signal: controller.signal, onWaiting: reportWaiting });
        await reported;
        controller.abort();
        await rejects(waiting, /AbortError|aborted/i);
        await owner.close();
        const next = await open();
        await next.close();
      },
    },
    {
      label: "several waiting OPFS opens take ownership in turn",
      async run(workspaceName, open) {
        const owner = await open();
        const stages = [[], [], []] as string[][];
        let waitingReported = 0,
          reportAllWaiting!: () => void;
        const reported = new Promise<void>((resolve) => {
          reportAllWaiting = resolve;
        });
        const waiters = stages.map((stagesForWaiter) =>
          open({
            onWaiting() {
              if (++waitingReported === stages.length) reportAllWaiting();
            },
            onStartupStage(stage) {
              stagesForWaiter.push(stage);
            },
          }),
        );
        await reported;
        const snapshot = await navigator.locks.query();
        assert(
          snapshot.pending?.filter((lock) => lock.name === `bun-wasm:filesystem:${workspaceName}`)
            .length === stages.length,
          "not every waiter queued its lock",
        );
        await owner.close();
        for (const [index, waiter] of waiters.entries()) {
          const storage = await waiter;
          try {
            assert(
              stages[index]!.includes("filesystem-lock-acquired"),
              `waiter ${index} did not acquire: ${JSON.stringify(stages[index])}`,
            );
          } finally {
            await storage.close();
          }
        }
      },
    },
    {
      label: "more than 253 payload reads use a genuinely bounded sync-handle cache",
      async run(_name, open) {
        await withSyncHandles(async (counts) => {
          const storage = await open();
          try {
            const count = 320;
            await storage.persist(manyFiles(count));
            await storage.flush();
            // Reopen to prove startup stays lazy and all reads go through the real worker-only API.
            await storage.close();
            const reopened = await open();
            try {
              await reopened.load();
              assert(counts.active === 0, "opening metadata must not pre-open payload handles");
              const before = counts.opened;
              await assertChurnReads(reopened, count);
              assert(
                counts.opened - before >= count * 2,
                "all churn reads must acquire real sync handles, not silently fall back",
              );
              const opened = counts.opened;
              await reopened.read(`file:${count + 1}`);
              assert(counts.opened === opened, "a hot payload must reuse its cached handle");
              const resources = reopened.resources();
              assert(
                resources.opfsCachedHandles! <= 64,
                "the retained read cache stays within its default bound",
              );
              assert(
                counts.peak <= resources.opfsHandleLimit!,
                `real sync-handle peak ${counts.peak} exceeds declared total bound ${resources.opfsHandleLimit}`,
              );
              assert(
                counts.peak < 253,
                "actual live handles must stay below Safari's sync-access cap, including transient handles",
              );
              assert(
                counts.active === resources.opfsHandles,
                "resource accounting matches actual live handles",
              );
            } finally {
              await reopened.close();
            }
            assert(counts.active === 0, "close releases every actual sync access handle");
          } finally {
            await storage.close();
          }
        });
      },
    },
    {
      label: "transient sync-access creation failures retry before opening a real handle",
      async run(_name, open) {
        const failures = ["NotReadableError", "NoModificationAllowedError", "InvalidStateError"];
        let remaining = 0,
          failure = "",
          attempts = 0;
        await withSyncHandles(
          async (counts) => {
            const storage = await open();
            try {
              await storage.persist(manyFiles(failures.length));
              for (let index = 0; index < failures.length; index++) {
                failure = failures[index]!;
                remaining = 2;
                attempts = 0;
                const opened = counts.opened;
                assert(
                  (await storage.read(`file:${index + 2}`))[0] === index,
                  "read succeeds after transient sync failure",
                );
                assert(
                  Number(attempts) === 3 && remaining === 0,
                  `${failure} must retry twice then acquire a handle`,
                );
                assert(
                  counts.opened === opened + 1,
                  "successful retry must use a real sync handle",
                );
              }
            } finally {
              await storage.close();
            }
            assert(counts.active === 0, "retrying handle creation leaks no handles");
          },
          (file) => {
            if (!file.name.startsWith("p-")) return;
            attempts++;
            if (remaining > 0) {
              remaining--;
              throw new DOMException("injected transient sync failure", failure);
            }
          },
        );
      },
    },
    {
      label: "sync-access retries are bounded, map errors, and can recover on a later read",
      async run(_name, open) {
        let failure: string | undefined,
          attempts = 0;
        await withSyncHandles(
          async (counts) => {
            const storage = await open();
            try {
              await storage.persist(batch(1));
              failure = "NoModificationAllowedError";
              await rejectsCode(storage.read("file:1"), "EIO");
              assert(Number(attempts) === 6, `expected six bounded attempts, got ${attempts}`);
              assert(counts.active === 0, "failed sync opens do not consume the cache");
              failure = "SecurityError";
              attempts = 0;
              await rejectsCode(storage.read("file:1"), "EIO");
              assert(Number(attempts) === 1, "non-transient sync errors must not be retried");
              failure = "QuotaExceededError";
              attempts = 0;
              await rejectsCode(storage.read("file:1"), "ENOSPC");
              assert(Number(attempts) === 1, "sync-open quota maps to ENOSPC without retrying");
              failure = undefined;
              assert(
                new TextDecoder().decode(await storage.read("file:1")) === "v1",
                "a later read recovers after exhausted sync retries",
              );
              assert(
                storage.resources().opfsHandles === 1,
                "recovered read acquires a real handle",
              );
            } finally {
              await storage.close();
            }
            assert(
              counts.active === 0,
              "failed opens followed by successful retry leak no handles",
            );
          },
          (file) => {
            if (failure && file.name.startsWith("p-")) {
              attempts++;
              throw new DOMException("injected sync-open failure", failure);
            }
          },
        );
      },
    },
    {
      label: "payload quota maps to ENOSPC and the same failed write can be retried after reopen",
      async run(_name, open) {
        let fail = false,
          injected = false;
        await withSyncHandles(
          async (counts) => {
            const storage = await open();
            try {
              await storage.persist(batch(1));
              fail = true;
              await rejectsCode(storage.persist(batch(2)), "ENOSPC");
              await rejectsCode(storage.flush(), "ENOSPC");
              assert(injected, "quota fault must hit the real sync payload write");
              assert(
                (await storage.load())?.generation === 1,
                "failed payload write leaves committed in-memory tree unchanged",
              );
            } finally {
              fail = false;
              await storage.close();
            }
            assert(counts.active === 0, "failed payload writes close every actual handle");
            const reopened = await open();
            try {
              assert(
                (await reopened.load())?.generation === 1,
                "failed payload write preserves prior snapshot after reopen",
              );
              await reopened.persist(batch(2));
              await reopened.flush();
            } finally {
              await reopened.close();
            }
            const final = await open();
            try {
              assert(
                (await final.load())?.generation === 2,
                "same generation and immutable payload key can be retried",
              );
              assert(
                new TextDecoder().decode(await final.read("file:2")) === "v2",
                "retry publishes complete payload bytes",
              );
            } finally {
              await final.close();
            }
            assert(counts.active === 0, "successful retry leaks no actual handles");
          },
          undefined,
          (file, access) =>
            file.name.startsWith("p-")
              ? replaceWrite(access, (buffer, options) => {
                  if (fail && !injected) {
                    injected = true;
                    access.write(buffer.subarray(0, 1), options);
                    throw new DOMException("injected partial payload quota", "QuotaExceededError");
                  }
                  return access.write(buffer, options);
                })
              : access,
        );
      },
    },
    {
      label: "torn snapshot quota retains the previous generation and supports recovery writes",
      async run(name, open) {
        let fail = false,
          injected = false;
        await withSyncHandles(
          async (counts) => {
            const storage = await open();
            try {
              await storage.persist(batch(1));
              fail = true;
              await rejectsCode(storage.persist(batch(2)), "ENOSPC");
              await rejectsCode(storage.flush(), "ENOSPC");
              assert(injected, "snapshot fault must hit a real sync write");
              assert(
                (await storage.load())?.generation === 1,
                "failed snapshot does not publish its in-memory index",
              );
            } finally {
              fail = false;
              await storage.close();
            }
            assert(counts.active === 0, "failed snapshot write closes its actual sync handle");
            // A killed worker cannot run rollback. Leave the same torn-file shape explicitly
            // so reopen also covers interruption, not just the synchronous error cleanup path.
            const metadata = await metadataDirectory(name);
            const torn = await metadata.getFileHandle("snapshot-2-interrupted.json", {
              create: true,
            });
            const writable = await torn.createWritable();
            try {
              await writable.write(bytes('{"json":'));
              await writable.close();
            } catch (error) {
              await writable.abort().catch(() => {});
              throw error;
            }
            const reopened = await open();
            try {
              assert(
                (await reopened.load())?.generation === 1,
                "torn newest snapshot must fall back, never erase the tree",
              );
              assert(
                new TextDecoder().decode(await reopened.read("file:1")) === "v1",
                "old snapshot payload survives failed cleanup boundary",
              );
              await reopened.persist(batch(2));
              await reopened.flush();
            } finally {
              await reopened.close();
            }
            const final = await open();
            try {
              assert(
                (await final.load())?.generation === 2,
                "recovery can publish the formerly failed generation",
              );
              assert(
                new TextDecoder().decode(await final.read("file:2")) === "v2",
                "recovered generation has intact bytes",
              );
            } finally {
              await final.close();
            }
            assert(counts.active === 0, "snapshot recovery releases all real handles");
          },
          undefined,
          (file, access) => {
            if (!file.name.startsWith("snapshot-")) return access;
            return replaceWrite(access, (buffer, options) => {
              if (fail && !injected) {
                injected = true;
                access.write(buffer.subarray(0, Math.min(7, buffer.length)), options);
                throw new DOMException("injected torn snapshot quota", "QuotaExceededError");
              }
              return access.write(buffer, options);
            });
          },
        );
      },
    },
    {
      label: "corrupt newest OPFS snapshot recovers the prior copy and can reuse its generation",
      async run(name, open) {
        const storage = await open();
        for (let generation = 1; generation <= 3; generation++)
          await storage.persist(batch(generation));
        await storage.flush();
        await storage.close();
        const metadata = await metadataDirectory(name);
        let corrupted = 0;
        for await (const [entryName, entry] of metadata.entries()) {
          if (entry.kind !== "file" || !entryName.startsWith("snapshot-3-")) continue;
          const writable = await (entry as FileSystemFileHandle).createWritable();
          try {
            await writable.write(bytes("torn newest snapshot"));
            await writable.close();
          } catch (error) {
            await writable.abort().catch(() => {});
            throw error;
          }
          corrupted++;
        }
        assert(corrupted === 1, "must corrupt the newest committed snapshot, not the older copy");
        const recovered = await open();
        assert(
          (await recovered.load())?.generation === 2,
          "corrupt newest snapshot recovers the retained older generation",
        );
        assert(
          new TextDecoder().decode(await recovered.read("file:2")) === "v2",
          "older snapshot payload survives collection",
        );
        await recovered.persist(batch(3, "replacement"));
        await recovered.flush();
        await recovered.close();
        const final = await open();
        assert(
          (await final.load())?.generation === 3,
          "recovery can reuse the corrupt generation number",
        );
        assert(
          new TextDecoder().decode(await final.read("file:3")) === "replacement",
          "abandoned payload bytes cannot replace the recovery edit",
        );
      },
    },
    {
      label: "interrupted first checkpoint recovers the empty baseline and can retry the same key",
      async run(name, open) {
        let fail = true,
          injected = false;
        await withSyncHandles(
          async (counts) => {
            const storage = await open();
            try {
              await rejectsCode(storage.persist(batch(1)), "ENOSPC");
              assert(injected, "failure must occur after the durable empty baseline was written");
            } finally {
              fail = false;
              await storage.close();
            }
            assert(counts.active === 0, "first-checkpoint failure closes every actual sync handle");
            // Reproduce what a killed worker leaves, without allowing its rollback to remove it.
            const workspace = await workspaceDirectory(name);
            const data = await workspace.getDirectoryHandle("data");
            await writeRaw(
              await data.getFileHandle(`p-${encodedTestName("file:1")}`, { create: true }),
              bytes("partial"),
            );
            const metadata = await metadataDirectory(name);
            await writeRaw(
              await metadata.getFileHandle("snapshot-1-interrupted.json", { create: true }),
              bytes('{"json":'),
            );
            const recovered = await open();
            try {
              const index = await recovered.load();
              assert(
                index?.generation === 0 && index.nodes.length === 1,
                "first interrupted checkpoint recovers its explicit empty baseline",
              );
              assert(
                index.nodes[0]?.kind === "dir" && index.nodes[0].children?.length === 0,
                "empty baseline contains no half-published namespace",
              );
              await rejects(recovered.read("file:1"), /Missing|ENOENT|NotFound/);
              await recovered.persist(batch(1));
              await recovered.flush();
            } finally {
              await recovered.close();
            }
            const final = await open();
            try {
              assert(
                (await final.load())?.generation === 1,
                "first generation can be retried after interruption",
              );
              assert(
                new TextDecoder().decode(await final.read("file:1")) === "v1",
                "uncommitted orphan bytes are replaced by the retry",
              );
            } finally {
              await final.close();
            }
            assert(counts.active === 0, "first-checkpoint recovery leaks no native handles");
          },
          undefined,
          (file, access) =>
            file.name.startsWith("snapshot-") && file.name !== "snapshot-initial.json"
              ? replaceWrite(access, (buffer, options) => {
                  if (fail && !injected) {
                    injected = true;
                    access.write(buffer.subarray(0, Math.min(7, buffer.length)), options);
                    throw new DOMException(
                      "injected first-checkpoint interruption",
                      "QuotaExceededError",
                    );
                  }
                  return access.write(buffer, options);
                })
              : access,
        );
      },
    },
    {
      label: "unknown crash payloads are swept once after publication, never during lazy load",
      async run(name, open) {
        const storage = await open();
        await storage.persist(batch(1));
        await storage.close();
        const data = await (await workspaceDirectory(name)).getDirectoryHandle("data");
        const orphan = `p-${encodedTestName("crash-orphan")}`;
        await writeRaw(
          await data.getFileHandle(orphan, { create: true }),
          bytes("uncommitted crash residue"),
        );
        const prototype = FileSystemDirectoryHandle.prototype;
        const original = prototype.entries;
        let loading = true,
          sweeps = 0;
        prototype.entries = function () {
          if (this.name === "data") {
            assert(!loading, "lazy load must not enumerate the payload directory");
            sweeps++;
          }
          return original.call(this);
        };
        try {
          const recovered = await open();
          try {
            assert(
              (await recovered.load())?.generation === 1,
              "orphan does not disturb the committed snapshot",
            );
            assert(
              Number(sweeps) === 0,
              "load reads only metadata, even in the presence of orphan data",
            );
            loading = false;
            await recovered.persist({ ...batch(2), retainedData: ["file:1"] });
            assert(
              Number(sweeps) === 1,
              "first successful publication sweeps unknown crash remnants",
            );
            await rejects(data.getFileHandle(orphan), /NotFound/);
            await recovered.persist({ ...batch(3), retainedData: ["file:1"] });
            assert(Number(sweeps) === 1, "later checkpoints do not rescan the payload directory");
            assert(
              new TextDecoder().decode(await recovered.read("file:1")) === "v1",
              "orphan sweep preserves runtime-pinned payloads",
            );
            assert(
              new TextDecoder().decode(await recovered.read("file:2")) === "v2",
              "orphan sweep preserves the older rollback snapshot",
            );
            assert(
              new TextDecoder().decode(await recovered.read("file:3")) === "v3",
              "orphan sweep preserves the newly published snapshot",
            );
          } finally {
            loading = false;
            await recovered.close();
          }
        } finally {
          prototype.entries = original;
        }
      },
    },
    {
      label: "pending garbage cannot delete a payload re-adopted by a later checkpoint",
      async run(_name, open) {
        const storage = await open();
        const prototype = FileSystemDirectoryHandle.prototype;
        const original = prototype.removeEntry;
        const oldPayload = `p-${encodedTestName("file:1")}`;
        let blockRemoval = false,
          failures = 0;
        prototype.removeEntry = async function (entryName, options) {
          if (blockRemoval && this.name === "data" && entryName === oldPayload) {
            failures++;
            throw new DOMException("injected busy garbage payload", "NoModificationAllowedError");
          }
          return original.call(this, entryName, options);
        };
        try {
          await storage.persist(batch(1));
          await storage.persist(batch(2));
          blockRemoval = true;
          await storage.persist(batch(3));
          assert(failures > 0, "third checkpoint must attempt collection of the first payload");
          assert(
            (await storage.load())?.generation === 3,
            "failed garbage deletion must not roll back publication",
          );
          blockRemoval = false;
          const adopted = batch(4, "v1");
          adopted.upserts[1]!.data = "file:1";
          adopted.data = new Map([["file:1", bytes("v1")]]);
          await storage.persist(adopted);
          await storage.flush();
          assert(
            new TextDecoder().decode(await storage.read("file:1")) === "v1",
            "pending garbage entry must be cancelled when its key is live again",
          );
        } finally {
          prototype.removeEntry = original;
          await storage.close();
        }
        const reopened = await open();
        assert(
          (await reopened.load())?.generation === 4,
          "re-adopted generation survives reopening",
        );
        assert(
          new TextDecoder().decode(await reopened.read("file:1")) === "v1",
          "re-adopted payload remains on disk after queued garbage collection",
        );
      },
    },
    {
      label: "initial empty-baseline quota maps to ENOSPC and can be retried",
      async run(_name, open) {
        let fail = true,
          injected = false;
        await withSyncHandles(
          async (counts) => {
            const storage = await open();
            try {
              await rejectsCode(storage.persist(batch(1)), "ENOSPC");
              await rejectsCode(storage.flush(), "ENOSPC");
              assert(injected, "fault must hit the durable initial baseline write");
            } finally {
              fail = false;
              await storage.close();
            }
            assert(counts.active === 0, "baseline write failure releases its real native handle");
            const recovered = await open();
            try {
              const index = await recovered.load();
              assert(
                index === undefined || index.generation === 0,
                "a failed baseline cannot fabricate a committed namespace",
              );
              await recovered.persist(batch(1));
              await recovered.flush();
              assert(
                new TextDecoder().decode(await recovered.read("file:1")) === "v1",
                "baseline failure leaves the first checkpoint retryable",
              );
            } finally {
              await recovered.close();
            }
            assert(counts.active === 0, "baseline retry releases every real native handle");
          },
          undefined,
          (file, access) =>
            file.name === "snapshot-initial.json"
              ? replaceWrite(access, (buffer, options) => {
                  if (fail && !injected) {
                    injected = true;
                    access.write(buffer.subarray(0, Math.min(7, buffer.length)), options);
                    throw new DOMException("injected initial-baseline quota", "QuotaExceededError");
                  }
                  return access.write(buffer, options);
                })
              : access,
        );
      },
    },
    {
      label:
        "selective fsync preserves its file and namespace when an unrelated unsynced payload is lost",
      async run(name, open) {
        let observe = false;
        const flushed: string[] = [];
        const aName = `p-${encodedTestName("file:2")}`,
          bName = `p-${encodedTestName("file:3")}`;
        await withSyncHandles(
          async (counts) => {
            const storage = await open();
            try {
              // Keep a valid older namespace so recovery cannot pass by substituting that tree.
              await storage.persist(batch(1));
              await storage.flush();
              await storage.persist({ ...manyFiles(2), generation: 2 });
              observe = true;
              await storage.flush(["file:2"]);
            } finally {
              await storage.close();
              observe = false;
            }
            assert(
              flushed.includes(aName),
              "selective fsync flushes the requested real payload handle",
            );
            assert(
              !flushed.includes(bName),
              "selective fsync and close must not flush an unrelated dirty payload",
            );
            const snapshotFlush = flushed.findIndex((fileName) =>
              fileName.startsWith("snapshot-2-"),
            );
            assert(
              snapshotFlush > flushed.indexOf(aName),
              "selective fsync flushes the naming snapshot after the selected payload",
            );
            assert(counts.active === 0, "close releases both selected and unselected real handles");
            // Explicit power-loss model: an unflushed payload may disappear independently.
            const data = await (await workspaceDirectory(name)).getDirectoryHandle("data");
            await data.removeEntry(bName);
            const recovered = await open();
            try {
              const index = await recovered.load();
              assert(
                index?.generation === 2,
                "loss of an unrelated unsynced payload must not erase or substitute the naming snapshot",
              );
              assert(
                index.nodes.some((node) => node.data === "file:3"),
                "the current namespace retains the missing unrelated file rather than hiding it",
              );
              const a = await recovered.read("file:2");
              assert(
                a.length === 1 && a[0] === 0,
                "fsynced payload bytes survive the modeled loss",
              );
              await rejectsCode(recovered.read("file:3"), "ENOENT");
              await recovered.flush(["file:2"]);
            } finally {
              await recovered.close();
            }
            assert(counts.active === 0, "selective recovery releases every real sync handle");
          },
          undefined,
          (file, access) =>
            new Proxy(access, {
              get(target, key) {
                if (key === "flush")
                  return () => {
                    if (observe) flushed.push(file.name);
                    target.flush();
                  };
                const value = Reflect.get(target, key, target);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }),
        );
      },
    },
    {
      label: "OPFS persists format identity and adopts validated unmarked data",
      async run(name, open) {
        const storage = await open();
        await storage.persist(batch(1, "legacy data"));
        await storage.flush();
        await storage.close();
        const metadata = await metadataDirectory(name);
        await metadata.getFileHandle(`format-${OPFS_FORMAT}`);
        await metadata.removeEntry(`format-${OPFS_FORMAT}`);
        const adopted = await open();
        assert((await adopted.load())?.generation === 1, "legacy namespace survives adoption");
        assert(
          new TextDecoder().decode(await adopted.read("file:1")) === "legacy data",
          "legacy payload survives adoption",
        );
        await adopted.close();
        await metadata.getFileHandle(`format-${OPFS_FORMAT}`);
      },
    },
    {
      label: "OPFS rejects mismatched identity without replacing saved data",
      async run(name, open) {
        const storage = await open();
        await storage.persist(batch(1, "preserved"));
        await storage.flush();
        await storage.close();
        const metadata = await metadataDirectory(name);
        await metadata.removeEntry(`format-${OPFS_FORMAT}`);
        await metadata.getFileHandle("format-another-v9", { create: true });
        const reopened = await open();
        await rejects(reopened.load(), "format identity");
        await reopened.close();
        if (filesystemWorkerURL !== undefined)
          await runtimeInvalidStorageCase(name, "opfs-memory", filesystemWorkerURL);
        await metadata.getFileHandle("format-another-v9");
        await metadata.removeEntry("format-another-v9");
        const restored = await open();
        assert((await restored.load())?.generation === 1, "failed open preserves namespace");
        assert(
          new TextDecoder().decode(await restored.read("file:1")) === "preserved",
          "failed open preserves payload",
        );
        await restored.close();
      },
    },
    {
      label: "OPFS does not adopt unmarked unknown metadata",
      async run(name, open) {
        const storage = await open();
        await storage.persist(batch(1));
        await storage.close();
        const metadata = await metadataDirectory(name);
        await metadata.removeEntry(`format-${OPFS_FORMAT}`);
        await metadata.getFileHandle("foreign-layout", { create: true });
        const reopened = await open();
        await rejects(reopened.load(), "metadata layout");
        await reopened.close();
        if (filesystemWorkerURL !== undefined)
          await runtimeInvalidStorageCase(name, "opfs-memory", filesystemWorkerURL);
        await metadata.getFileHandle("foreign-layout");
        await rejects(metadata.getFileHandle(`format-${OPFS_FORMAT}`), "NotFound");
      },
    },
    {
      label: "all corrupt OPFS snapshots reject instead of resetting existing storage",
      async run(name, open) {
        const storage = await open();
        for (let generation = 1; generation <= 3; generation++)
          await storage.persist(batch(generation));
        await storage.close();
        const metadata = await metadataDirectory(name);
        let corrupted = 0;
        for await (const [name, entry] of metadata.entries()) {
          if (entry.kind !== "file" || !name.startsWith("snapshot-")) continue;
          const writable = await (entry as FileSystemFileHandle).createWritable();
          try {
            await writable.write(bytes("not a checksummed snapshot"));
            await writable.close();
          } catch (error) {
            await writable.abort().catch(() => {});
            throw error;
          }
          corrupted++;
        }
        assert(corrupted > 0, "must corrupt at least one actual snapshot");
        const reopened = await open();
        await rejects(reopened.load(), "corrupt");
        await rejects(reopened.persist(batch(2)), "corrupt");
        await reopened.close();
        if (filesystemWorkerURL !== undefined)
          await runtimeInvalidStorageCase(name, "opfs-memory", filesystemWorkerURL);
      },
    },
    {
      label: "K10 OPFS marker-first cutover and interrupted recovery",
      async run(name, open) {
        // Seed a real browser OPFS v1 workspace with lone surrogates, literal U+FFFD, and legacy publication.
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(`bun-wasm-${encodedTestName(name)}`, {
          create: true,
        });
        const metadata = (await dir.getDirectoryHandle("metadata", { create: true })) as Directory;
        const data = await dir.getDirectoryHandle("data", { create: true });
        await metadata.getFileHandle(`format-${LEGACY_OPFS_FORMAT}`, { create: true });
        const payloadFile = await data.getFileHandle(`p-${encodedTestName("p:1")}`, {
          create: true,
        });
        await writeRaw(payloadFile, bytes("opfs-legacy-bytes"));
        const legacySnapshot = await encodeRecord({
          version: 1,
          generation: 3,
          root: 1,
          publication: {
            kind: "settled-publication-v1",
            cut: { history: "old-opfs-history", generation: 3 },
            sessionSerial: 1,
            limits: workspacePublication.limits,
            receipts: [],
            changes: [],
            contentVersions: [],
          },
          nodes: [
            {
              ino: 1,
              kind: "dir",
              ...storedTimes(10),
              mode: 0o700,
              size: 0,
              children: [
                ["bad\ud800", 2],
                ["\ufffd", 3],
                ["sym", 4],
              ],
            },
            { ino: 2, kind: "file", ...storedTimes(11), mode: 0o600, size: 17, data: "p:1" },
            { ino: 3, kind: "file", ...storedTimes(12), mode: 0o600, size: 0 },
            { ino: 4, kind: "symlink", ...storedTimes(13), mode: 0o600, size: 3, target: "\udc80" },
          ],
        });
        const snapHandle = await metadata.getFileHandle("snapshot-3-legacy.json", { create: true });
        await writeRaw(snapHandle, bytes(JSON.stringify(legacySnapshot)));
        // Simulate interrupted cutover: format-v2 already written + torn v2 snapshot + intact v1 snapshot.
        await metadata.getFileHandle(`format-${OPFS_FORMAT}`, { create: true });
        const tornHandle = await metadata.getFileHandle("snapshot-4-torn.json", { create: true });
        await writeRaw(tornHandle, bytes('{"json":"{corrupt'));

        const storage = await open();
        try {
          const loaded = await storage.load();
          assert(
            loaded?.generation === 4,
            `expected migrated generation 4, got ${loaded?.generation}`,
          );
          assert(loaded?.publication === undefined, "OPFS migration strips legacy publication");
          const rootNode = loaded?.nodes.find((node) => node.ino === 1);
          assert(
            rootNode?.children?.some(([entry]) => entry === projectLegacyPath("bad\ud800")),
            "OPFS migration projected lone surrogate name",
          );
          assert(
            rootNode?.children?.some(([entry]) => entry === "\ufffd"),
            "OPFS migration preserved literal U+FFFD",
          );
          assert(
            loaded?.nodes.find((node) => node.ino === 4)?.target === "\udced\udcb2\udc80",
            "OPFS migration projected lone surrogate target",
          );
          assert(
            new TextDecoder().decode(await storage.read("p:1")) === "opfs-legacy-bytes",
            "OPFS migration preserved payload bytes",
          );
          await metadata.getFileHandle(`format-${OPFS_FORMAT}`);
          await rejects(metadata.getFileHandle(`format-${LEGACY_OPFS_FORMAT}`), "NotFound");
        } finally {
          await storage.close();
        }

        // Reopen with stale format-v1 re-introduced -> must NOT double-project the migrated v2 snapshot!
        await metadata.getFileHandle(`format-${LEGACY_OPFS_FORMAT}`, { create: true });
        const reopened = await open();
        try {
          const loaded = await reopened.load();
          assert(
            loaded?.nodes.find((node) => node.ino === 4)?.target === "\udced\udcb2\udc80",
            "OPFS recovery must not double-project migrated target",
          );
          await rejects(metadata.getFileHandle(`format-${LEGACY_OPFS_FORMAT}`), "NotFound");
        } finally {
          await reopened.close();
        }
      },
    },
    {
      label: "K10 OPFS pre-decode snapshot size bound and 3x migrated recovery",
      run: (name, open) => k10OpfsRecoveryBoundsCase(name, open),
    },
  ];
}

async function k10OpfsRecoveryBoundsCase(
  name: string,
  open: () => Promise<OpfsStorage>,
): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const ws = await root.getDirectoryHandle(`bun-wasm-${encodedTestName(name)}`, { create: true });
  const metadata = await ws.getDirectoryHandle("metadata", { create: true });
  await ws.getDirectoryHandle("data", { create: true });

  // Part 1: Oversized legacy OPFS snapshot file (> 12 MiB + 1 KiB) must be rejected BEFORE JSON.parse.
  await metadata.getFileHandle(`format-${LEGACY_OPFS_FORMAT}`, { create: true });
  const oversizedBytes = new Uint8Array(LEGACY_NAMESPACE_METADATA_POLICY.recoveryFileBytes + 64);
  oversizedBytes.fill(0x20);
  const oversizedHandle = await metadata.getFileHandle("snapshot-1-oversized.json", {
    create: true,
  });
  await writeRaw(oversizedHandle, oversizedBytes);

  const nativeParse = JSON.parse;
  let oversizedParses = 0;
  JSON.parse = function (text: string, reviver?: Parameters<typeof JSON.parse>[1]) {
    if (typeof text === "string" && text.length >= 1_000_000) oversizedParses++;
    return nativeParse.call(this, text, reviver);
  };
  let oversizedError: unknown;
  try {
    const storage = await open();
    try {
      await storage.load();
    } catch (error) {
      oversizedError = error;
    } finally {
      await storage.close();
    }
  } finally {
    JSON.parse = nativeParse;
  }
  assert(
    oversizedError instanceof VfsError && oversizedError.code === "INVALID_VFS_FORMAT",
    `oversized OPFS snapshot must fail format check, got ${String(oversizedError)}`,
  );
  assert(
    oversizedParses === 0,
    `oversized OPFS snapshot must reject before JSON.parse (${oversizedParses})`,
  );

  // Part 2: Valid current-format (format-v2) OPFS snapshot crossing the 8 MiB legacy cap (> 8 MiB,
  // <= 24 MiB) recovers cleanly in real browser OPFS.
  await metadata.removeEntry("snapshot-1-oversized.json");
  await metadata.removeEntry(`format-${LEGACY_OPFS_FORMAT}`);
  await metadata.getFileHandle(`format-${OPFS_FORMAT}`, { create: true });
  const entries: [string, number][] = [];
  const nodes: PersistedNode[] = [];
  // 4500 symlinks with 750-byte raw-byte targets -> ~9.2 MiB UTF-16 JSON (> 8 MiB legacy, < 24 MiB v2).
  const target = projectLegacyPath("\ud800".repeat(250));
  for (let i = 0; i < 4500; i++) {
    const ino = i + 2;
    entries.push([`s-${i}`, ino]);
    nodes.push({ ino, kind: "symlink", size: target.length, ...storedTimes(20), target });
  }
  nodes.unshift({ ino: 1, kind: "dir", size: 0, ...storedTimes(10), children: entries });
  const encoded = await encodeSnapshot({ version: 1, generation: 2, root: 1, nodes });
  assert(
    encoded.json.length * 2 > LEGACY_NAMESPACE_METADATA_POLICY.recoveryRecordBytes,
    `test fixture must cross legacy 8 MiB cap (${encoded.json.length * 2})`,
  );
  const migratedHandle = await metadata.getFileHandle("snapshot-2-migrated.json", {
    create: true,
  });
  await writeRaw(migratedHandle, bytes(JSON.stringify(encoded)));
  const migrated = await open();
  try {
    const loaded = await migrated.load();
    assert(loaded?.generation === 2, "migrated >8 MiB OPFS snapshot recovered");
    assert(loaded?.nodes.length === 4501, "all 4501 migrated nodes recovered");

    // Part 3: Writer refuses over-bound complete OPFS snapshot with ENOSPC before touching disk,
    // and an oversized corrupt newer snapshot skips before JSON.parse to recover fallback gen 2.
    const hugeTarget = projectLegacyPath("\ud800".repeat(1200));
    const hugeEntries: [string, number][] = entries.slice();
    const hugeNodes: PersistedNode[] = [];
    for (let i = 0; i < 2000; i++) {
      const ino = 4502 + i;
      hugeEntries.push([`h-${i}`, ino]);
      hugeNodes.push({
        ino,
        kind: "symlink",
        size: hugeTarget.length,
        ...storedTimes(30),
        target: hugeTarget,
      });
    }
    hugeNodes.unshift({ ino: 1, kind: "dir", size: 0, ...storedTimes(30), children: hugeEntries });
    let capError: unknown;
    try {
      await migrated.persist({
        generation: 3,
        root: 1,
        upserts: hugeNodes,
        removes: [],
        data: new Map(),
      });
    } catch (error) {
      capError = error;
    }
    assert(
      (capError as { code?: unknown })?.code === "ENOSPC",
      `over-bound OPFS snapshot must reject with ENOSPC, got ${String(capError)}`,
    );
  } finally {
    await migrated.close();
  }

  // Inject an oversized corrupt newest snapshot -> OPFS skips it pre-decode and recovers fallback gen 2.
  const hugeCorrupt = new Uint8Array(RAW_BYTES_NAMESPACE_METADATA_POLICY.recoveryFileBytes + 64);
  hugeCorrupt.fill(0x20);
  const corruptHandle = await metadata.getFileHandle("snapshot-99-oversized.json", {
    create: true,
  });
  await writeRaw(corruptHandle, hugeCorrupt);
  const fallback = await open();
  try {
    const loaded = await fallback.load();
    assert(
      loaded?.generation === 2,
      "OPFS fallback recovered gen 2 past oversized corrupt snapshot",
    );
  } finally {
    await fallback.close();
  }
}

/** Shared contracts and OPFS faults; a consumer-owned worker URL opts in to runtime probes. */
export function opfsStorageTests(
  filesystemWorkerURL?: string | URL,
  allocation?: StorageAllocationHooks,
): BrowserStorageTest[] {
  const shared: OpfsCase[] = storageContractCases().map(({ label, run }) => ({
    label,
    run: (name, open) => run(name, open),
  }));
  const runtime: OpfsCase[] =
    filesystemWorkerURL === undefined
      ? []
      : [
          {
            label: "runtime VFS selection preserves existing OPFS workspaces",
            run: (name, open) => runtimeVfsCase(name, "opfs-memory", filesystemWorkerURL, open),
          },
          {
            label:
              "runtime startup milestones exclude IndexedDB stages across the actual filesystem worker boundary",
            run: (name) => runtimeStartupCase(name, "opfs", filesystemWorkerURL),
          },
          {
            label: "deleteWorkspace lets an old-format OPFS workspace start fresh",
            run: (name) => startFreshCase(name, "opfs-memory", filesystemWorkerURL, ageOpfsStore),
          },
        ];
  return shared
    .concat(runtime, focusedCases(filesystemWorkerURL), opfsQualificationCases())
    .map(({ label, run }) => ({
      label,
      async run() {
        const name = allocation?.name() ?? `bun-wasm-opfs-test-${crypto.randomUUID()}`;
        await allocation?.allocate({
          kind: "opfs-directory",
          name: `bun-wasm-${encodedTestName(name)}`,
        });
        const opened: { cancel: AbortController; pending: Promise<OpfsStorage> }[] = [];
        const open = (options: OpfsStorageOptions = {}) => {
          const cancel = new AbortController();
          const signal = options.signal
            ? AbortSignal.any([cancel.signal, options.signal])
            : cancel.signal;
          const pending = OpfsStorage.open(name, { ...options, signal });
          opened.push({ cancel, pending });
          return pending;
        };
        await withStorageCleanup(
          () => run(name, open),
          async () => {
            // Failure owns queued opens too: abort pending requests before closing granted owners.
            for (const entry of opened) entry.cancel.abort();
            for (const entry of opened)
              await entry.pending
                .then(
                  (storage) => storage.close(),
                  () => {},
                )
                .catch(() => {});
            await OpfsStorage.delete(name);
          },
        );
      },
    }));
}

export async function runOpfsStorageTests(filter?: string): Promise<string[]> {
  const passed: string[] = [];
  for (const test of opfsStorageTests())
    if (!filter || test.label.includes(filter)) {
      await test.run();
      passed.push(test.label);
    }
  return passed;
}
