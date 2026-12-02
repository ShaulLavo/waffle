import { UnsupportedFormatError } from "./protocol.js";

/** Object stores of the pre-Phase-5 `packages/waffle/fs/` IndexedDB workspace database. */
const LEGACY_IDB_STORES = ["metadata", "journal", "data"] as const;
/** Directory holding diskfs volumes in OPFS (see `diskfs/opfs-io-worker.ts`). */
const DISKFS_OPFS_ROOT = "waffle-disks";
/** File the diskfs OPFS volume creates first and holds as its ownership lease. */
const DISKFS_OPFS_META = "meta";

/** The part of an OPFS directory handle the probe reads; it never creates or writes. */
export interface ProbeDirectory {
  getDirectoryHandle(name: string, options: { readonly create: false }): Promise<ProbeDirectory>;
  getFileHandle(name: string, options: { readonly create: false }): Promise<unknown>;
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

async function childDirectory(
  parent: ProbeDirectory,
  name: string,
): Promise<ProbeDirectory | undefined> {
  try {
    return await parent.getDirectoryHandle(name, { create: false });
  } catch {
    return undefined;
  }
}

async function hasFile(parent: ProbeDirectory, name: string): Promise<boolean> {
  try {
    await parent.getFileHandle(name, { create: false });
    return true;
  } catch {
    return false;
  }
}

async function hasDiskfsOpfsVolume(root: ProbeDirectory, workspace: string): Promise<boolean> {
  const disks = await childDirectory(root, DISKFS_OPFS_ROOT);
  const volume = disks ? await childDirectory(disks, workspace) : undefined;
  return volume ? hasFile(volume, DISKFS_OPFS_META) : false;
}

async function defaultOpfsRoot(): Promise<ProbeDirectory | undefined> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return undefined;
  return navigator.storage.getDirectory();
}

/**
 * Refuse a workspace whose only OPFS state is the legacy `fs/` layout. Phase 5 neither reads nor
 * migrates it, and must not silently format an empty volume beside it. The legacy directory is
 * inspected, never modified.
 */
export async function rejectLegacyOpfsWorkspace(
  workspace: string,
  root?: ProbeDirectory,
): Promise<void> {
  const opfs = root ?? (await defaultOpfsRoot());
  if (!opfs || (await hasDiskfsOpfsVolume(opfs, workspace))) return;
  const legacy = await childDirectory(opfs, legacyOpfsDirectoryName(workspace));
  if (!legacy || !(await childDirectory(legacy, "metadata"))) return;
  throw new UnsupportedFormatError(
    `OPFS workspace "${workspace}" uses the legacy Waffle fs format; expected waffle-diskfs-v1`,
  );
}

function openExistingDatabase(
  factory: ProbeDatabaseFactory,
  name: string,
): Promise<ProbeDatabase | null> {
  return new Promise((resolve) => {
    const request = factory.open(name);
    // A database that vanished since listing must not be recreated by this probe.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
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
): Promise<void> {
  if (!factory || typeof factory.databases !== "function") return;
  const listed = await factory.databases().catch(() => []);
  const names = new Set(listed.map((entry) => entry.name));
  if (names.has(diskfsDatabase) || !names.has(workspace)) return;
  const db = await openExistingDatabase(factory, workspace);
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
