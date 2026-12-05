import { Errno, VfsErrnoError } from "../errno.js";
import { UnsupportedFormatError } from "./protocol.js";

/** Object stores of the pre-Phase-5 `packages/waffle/fs/` IndexedDB workspace database. */
const LEGACY_IDB_STORES = ["metadata", "journal", "data"] as const;
/** Directory holding diskfs volumes in OPFS (see `diskfs/opfs-io-worker.ts`). */
const DISKFS_OPFS_ROOT = "waffle-disks";
/** File the diskfs OPFS volume creates first and holds as its ownership lease. */
const DISKFS_OPFS_META = "meta";
/** A diskfs OPFS extent file name: `e` and the extent ID in canonical decimal. */
const DISKFS_OPFS_EXTENT = /^e(0|[1-9]\d{0,9})$/;
/** Extent IDs are unsigned 32-bit. */
const MAX_DISKFS_EXTENT = 0xffff_ffff;

/** The kind of an OPFS directory entry, as `FileSystemHandle.kind` reports it. */
export interface ProbeEntry {
  readonly kind: "file" | "directory";
}

/** The part of an OPFS directory handle the probe reads; it never creates or writes. */
export interface ProbeDirectory {
  getDirectoryHandle(name: string, options: { readonly create: false }): Promise<ProbeDirectory>;
  getFileHandle(name: string, options: { readonly create: false }): Promise<unknown>;
  entries(): AsyncIterable<readonly [string, ProbeEntry]>;
}

interface ProbeDatabase {
  readonly objectStoreNames: { contains(name: string): boolean };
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

/**
 * Only a missing entry is absent. An entry of the other kind, or one the browser cannot inspect,
 * is an I/O error: treating it as absent could hide a damaged diskfs volume behind a legacy
 * refusal, or format beside it.
 */
function entryError(name: string, kind: "directory" | "file", err: unknown): Error | undefined {
  if (!(err instanceof DOMException)) return err instanceof Error ? err : new Error(String(err));
  if (err.name === "NotFoundError") return undefined;
  if (err.name === "TypeMismatchError") {
    return new VfsErrnoError(Errno.EIO, `OPFS entry "${name}" is not a ${kind}`);
  }
  return new VfsErrnoError(Errno.EIO, `Cannot inspect OPFS entry "${name}": ${err.name}`);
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
    const error = entryError(name, "directory", err);
    if (error) throw error;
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
    const error = entryError(name, "file", err);
    if (error) throw error;
    return false;
  }
}

/** Whether an entry is an extent file the diskfs OPFS I/O worker writes (`e<id>`). */
function isExtentFile([name, entry]: readonly [string, ProbeEntry]): boolean {
  const id = DISKFS_OPFS_EXTENT.exec(name)?.[1];
  return entry.kind === "file" && id !== undefined && Number(id) <= MAX_DISKFS_EXTENT;
}

/**
 * Whether `volume` holds an extent file. The signal is checked before the listing starts and
 * before each further read, so a cancelled probe starts no read, and a read in flight races it.
 */
async function hasExtentFile(volume: ProbeDirectory, signal?: AbortSignal): Promise<boolean> {
  // Chromium starts reading the directory as soon as the iterator is created.
  if (signal?.aborted) throw abortError(signal);
  const entries = volume.entries()[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await raceAbort(entries.next(), signal);
      if (next.done) return false;
      if (isExtentFile(next.value)) return true;
      if (signal?.aborted) throw abortError(signal);
    }
  } catch (err) {
    if (signal?.aborted || !(err instanceof DOMException)) throw err;
    throw new VfsErrnoError(Errno.EIO, `Cannot list OPFS volume: ${err.name}`);
  } finally {
    // Not awaited: a listing read left pending by cancellation must not hold up the abort.
    void entries.return?.()?.catch(() => {});
  }
}

/**
 * Whether a diskfs volume exists: its `meta` lease file is there. The OPFS I/O worker acquires
 * `meta` before it creates any extent, and extent reclamation leaves `meta` in place, so extents
 * without it are a damaged volume: an I/O error, never an absent volume that a legacy layout
 * could explain or a fresh open could format beside.
 */
async function hasDiskfsOpfsVolume(
  root: ProbeDirectory,
  workspace: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const disks = await childDirectory(root, DISKFS_OPFS_ROOT, signal);
  const volume = disks ? await childDirectory(disks, workspace, signal) : undefined;
  if (!volume) return false;
  if (await hasFile(volume, DISKFS_OPFS_META, signal)) return true;
  if (!(await hasExtentFile(volume, signal))) return false;
  // Where Web Locks are missing, another opener may be creating this volume: it creates `meta`
  // before the extent just found, so look again before calling the volume damaged.
  if (await hasFile(volume, DISKFS_OPFS_META, signal)) return true;
  throw new VfsErrnoError(
    Errno.EIO,
    `OPFS diskfs volume "${workspace}" has extent files but no "meta" file`,
  );
}

async function defaultOpfsRoot(signal?: AbortSignal): Promise<ProbeDirectory | undefined> {
  if (signal?.aborted) throw abortError(signal);
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return undefined;
  // The DOM library this package compiles against omits directory iteration (DOM.AsyncIterable).
  const root = navigator.storage.getDirectory() as unknown as Promise<ProbeDirectory>;
  return raceAbort(root, signal);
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

/**
 * Refuse a workspace whose only IndexedDB state is the legacy `fs/` database (named after the
 * workspace, with `metadata`, `journal` and `data` stores). The legacy database is opened at its
 * current version for inspection only, so it is never upgraded.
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
  try {
    const stores = db.objectStoreNames;
    if (!LEGACY_IDB_STORES.every((store) => stores.contains(store))) return;
  } finally {
    db.close();
  }
  throw new UnsupportedFormatError(
    `IndexedDB workspace "${workspace}" uses the legacy Waffle fs format; expected waffle-diskfs-v1`,
  );
}
