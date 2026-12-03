import { Errno, VfsErrnoError } from "../errno.js";
import { UnsupportedFormatError } from "./protocol.js";

/** Object stores of the pre-Phase-5 `packages/waffle/fs/` IndexedDB workspace database. */
const LEGACY_IDB_STORES = ["metadata", "journal", "data"] as const;
const LEGACY_IDB_OWNER_KEY = "waffle:owner";
const LEGACY_IDB_OWNER_VALUE = "waffle-fast-workspace";
const LEGACY_IDB_FORMAT_KEY = "format";
const LEGACY_IDB_FORMAT_PREFIX = "waffle-indexeddb-";
/** Directory holding diskfs volumes in OPFS (see `diskfs/opfs-io-worker.ts`). */
const DISKFS_OPFS_ROOT = "waffle-disks";
/** File the diskfs OPFS volume creates first and holds as its ownership lease. */
const DISKFS_OPFS_META = "meta";

/** The part of an OPFS directory handle the probe reads; it never creates or writes. */
export interface ProbeDirectory {
  getDirectoryHandle(name: string, options: { readonly create: false }): Promise<ProbeDirectory>;
  getFileHandle(name: string, options: { readonly create: false }): Promise<unknown>;
}

interface ProbeGetRequest {
  readonly result: unknown;
  onsuccess: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
}

interface ProbeObjectStore {
  get(key: string): ProbeGetRequest;
}

interface ProbeTransaction {
  oncomplete: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onabort: ((event: Event) => void) | null;
  abort(): void;
  objectStore(name: string): ProbeObjectStore;
}

interface ProbeDatabase {
  readonly objectStoreNames: { readonly length: number; contains(name: string): boolean };
  transaction(storeNames: string, mode?: IDBTransactionMode): ProbeTransaction;
  close(): void;
}

interface ProbeOpenRequest {
  readonly result: ProbeDatabase;
  readonly transaction: { abort(): void } | null;
  onsuccess: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onupgradeneeded: ((event: IDBVersionChangeEvent) => void) | null;
}

/** The part of `IDBFactory` the probe uses: listing, and opening at the current version. */
export interface ProbeDatabaseFactory {
  databases?(): Promise<readonly { readonly name?: string }[]>;
  open(name: string): ProbeOpenRequest;
}

/**
 * Name of the pre-Phase-5 OPFS workspace directory: `bun-wasm-` plus unpadded base64url of the
 * UTF-8 bytes of the JSON-encoded workspace name.
 */
export function legacyOpfsDirectoryName(workspace: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(workspace))) {
    binary += String.fromCharCode(byte);
  }
  const encoded = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `bun-wasm-${encoded}`;
}

async function childDirectory(
  parent: ProbeDirectory,
  name: string,
  signal?: AbortSignal,
): Promise<ProbeDirectory | undefined> {
  if (signal?.aborted) throw abortError(signal);
  try {
    return await raceAbort(parent.getDirectoryHandle(name, { create: false }), signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    return undefined;
  }
}

async function hasFile(
  parent: ProbeDirectory,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) throw abortError(signal);
  try {
    await raceAbort(parent.getFileHandle(name, { create: false }), signal);
    return true;
  } catch (err) {
    if (signal?.aborted) throw err;
    return false;
  }
}

async function hasDiskfsOpfsVolume(
  root: ProbeDirectory,
  workspace: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const disks = await childDirectory(root, DISKFS_OPFS_ROOT, signal);
  const volume = disks ? await childDirectory(disks, workspace, signal) : undefined;
  return volume ? hasFile(volume, DISKFS_OPFS_META, signal) : false;
}

async function defaultOpfsRoot(signal?: AbortSignal): Promise<ProbeDirectory | undefined> {
  if (signal?.aborted) throw abortError(signal);
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return undefined;
  return raceAbort(navigator.storage.getDirectory(), signal);
}

/**
 * Refuse a workspace whose only OPFS state is the legacy `fs/` layout. Phase 5 neither reads nor
 * migrates it, and must not silently format an empty volume beside it. The legacy directory is
 * inspected, never modified.
 */
export async function rejectLegacyOpfsWorkspace(
  workspace: string,
  root?: ProbeDirectory,
  signal?: AbortSignal,
): Promise<void> {
  const opfs = root ?? (await defaultOpfsRoot(signal));
  if (!opfs || (await hasDiskfsOpfsVolume(opfs, workspace, signal))) return;
  const legacy = await childDirectory(opfs, legacyOpfsDirectoryName(workspace), signal);
  if (!legacy || !(await childDirectory(legacy, "metadata", signal))) return;
  throw new UnsupportedFormatError(
    `OPFS workspace "${workspace}" uses the legacy Waffle fs format; expected waffle-diskfs-v1`,
  );
}

export function abortError(
  signal: AbortSignal,
  fallback = "Legacy workspace probe cancelled",
): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new VfsErrnoError(Errno.ECANCELED, fallback);
}

export function raceAbort<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  fallback = "Legacy workspace probe cancelled",
): Promise<T> {
  if (!signal) return pending;
  if (signal.aborted) {
    void pending.catch(() => {});
    return Promise.reject(abortError(signal, fallback));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal, fallback));
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function openExistingDatabase(
  factory: ProbeDatabaseFactory,
  name: string,
  signal?: AbortSignal,
): Promise<ProbeDatabase | null> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const request = factory.open(name);
    let settled = false;
    const finish = (error: Error | undefined, db: ProbeDatabase | null = null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(db);
    };
    const onAbort = () => finish(abortError(signal!));
    // A database that vanished since listing must not be recreated by this probe.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onsuccess = () => {
      if (settled) request.result.close();
      else finish(undefined, request.result);
    };
    request.onerror = () => finish(undefined, null);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function hasExactLegacyStores(db: ProbeDatabase): boolean {
  const stores = db.objectStoreNames;
  return (
    stores.length === LEGACY_IDB_STORES.length &&
    LEGACY_IDB_STORES.every((store) => stores.contains(store))
  );
}

function hasLegacyOwnershipMetadata(db: ProbeDatabase, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    let owner: unknown;
    let format: unknown;
    const tx = db.transaction("metadata", "readonly");
    const finish = (error: Error | undefined, matched = false) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(matched);
    };
    const onAbort = () => {
      try {
        tx.abort();
      } catch {}
      finish(abortError(signal!));
    };
    const store = tx.objectStore("metadata");
    const ownerReq = store.get(LEGACY_IDB_OWNER_KEY);
    const formatReq = store.get(LEGACY_IDB_FORMAT_KEY);
    ownerReq.onsuccess = () => {
      owner = ownerReq.result;
    };
    formatReq.onsuccess = () => {
      format = formatReq.result;
    };
    tx.oncomplete = () => {
      const isLegacy =
        owner === LEGACY_IDB_OWNER_VALUE ||
        (typeof format === "string" && format.startsWith(LEGACY_IDB_FORMAT_PREFIX));
      finish(undefined, isLegacy);
    };
    tx.onerror = () => finish(signal?.aborted ? abortError(signal) : undefined, false);
    tx.onabort = () => finish(signal?.aborted ? abortError(signal) : undefined, false);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Refuse a workspace whose only IndexedDB state is the legacy `fs/` database (named after the
 * workspace, with exact `metadata`, `journal` and `data` stores plus Waffle ownership metadata).
 * The database is opened at its current version for read-only inspection only, so it is never
 * upgraded, and foreign databases sharing store names are ignored.
 */
export async function rejectLegacyIndexedDbWorkspace(
  workspace: string,
  diskfsDatabase: string,
  factory: ProbeDatabaseFactory | undefined = globalThis.indexedDB,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortError(signal);
  if (!factory || typeof factory.databases !== "function") return;
  const listed = await raceAbort(
    factory.databases().catch(() => []),
    signal,
  );
  const names = new Set(listed.map((entry) => entry.name));
  if (names.has(diskfsDatabase) || !names.has(workspace)) return;
  const db = await openExistingDatabase(factory, workspace, signal);
  if (!db) return;
  let isLegacy = false;
  try {
    if (hasExactLegacyStores(db)) {
      isLegacy = await hasLegacyOwnershipMetadata(db, signal);
    }
  } finally {
    db.close();
  }
  if (!isLegacy) return;
  throw new UnsupportedFormatError(
    `IndexedDB workspace "${workspace}" uses the legacy Waffle fs format; expected waffle-diskfs-v1`,
  );
}
