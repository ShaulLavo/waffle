import { Errno, VfsErrnoError } from "../errno.js";
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT, isDiskfsOpfsExtentName } from "./opfs-layout.js";
import { NodeKinds } from "../../core/node-kinds.js";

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

export async function probeOpfsChildDirectory(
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
  return entry.kind === NodeKinds.FILE && isDiskfsOpfsExtentName(name);
}

async function scanForExtentFile(
  entries: AsyncIterator<readonly [string, ProbeEntry]>,
  signal?: AbortSignal,
): Promise<boolean> {
  for (;;) {
    const next = await raceAbort(entries.next(), signal);
    if (next.done) return false;
    if (isExtentFile(next.value)) return true;
    if (signal?.aborted) throw abortError(signal);
  }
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
    return await scanForExtentFile(entries, signal);
  } catch (err) {
    if (signal?.aborted || !(err instanceof DOMException)) throw err;
    throw new VfsErrnoError(Errno.EIO, `Cannot list OPFS volume: ${err.name}`);
  } finally {
    // Not awaited: a listing read left pending by cancellation must not hold up the abort.
    void entries.return?.()?.catch(() => {});
  }
}

export async function defaultOpfsRoot(signal?: AbortSignal): Promise<ProbeDirectory | undefined> {
  if (signal?.aborted) throw abortError(signal);
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return undefined;
  // The DOM library this package compiles against omits directory iteration (DOM.AsyncIterable).
  const root = navigator.storage.getDirectory() as unknown as Promise<ProbeDirectory>;
  return raceAbort(root, signal);
}

/**
 * Whether a diskfs volume exists: its `meta` lease file is there. The OPFS I/O worker acquires
 * `meta` before it creates any extent, and extent reclamation leaves `meta` in place, so extents
 * without it are a damaged volume: an I/O error, never an absent volume that a legacy layout
 * could explain or a fresh open could format beside.
 */
export async function hasDiskfsOpfsVolume(
  root: ProbeDirectory,
  workspace: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const disks = await probeOpfsChildDirectory(root, DISKFS_OPFS_ROOT, signal);
  if (!disks) return false;
  const volume = await probeOpfsChildDirectory(disks, workspace, signal);
  if (!volume) return false;
  if (await hasFile(volume, DISKFS_OPFS_META, signal)) return true;
  if (!(await hasExtentFile(volume, signal))) return false;
  // Where Web Locks are missing, another opener may be creating this volume: it creates `meta`
  // before the extent just found, so look again before calling the volume damaged.
  if (await hasFile(volume, DISKFS_OPFS_META, signal)) return true;
  throw new VfsErrnoError(
    Errno.EIO,
    `OPFS diskfs volume "${workspace}" has extent files but no "${DISKFS_OPFS_META}" file`,
  );
}
