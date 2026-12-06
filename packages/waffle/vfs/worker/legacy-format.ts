import {
  abortError,
  defaultOpfsRoot,
  hasDiskfsOpfsVolume,
  probeOpfsChildDirectory,
  raceAbort,
  type ProbeDirectory,
  type ProbeEntry,
} from "../diskfs/opfs-probe.js";
import { UnsupportedFormatError } from "./protocol.js";

export { abortError, raceAbort, type ProbeDirectory, type ProbeEntry };

/** Object stores of the pre-Phase-5 `packages/waffle/fs/` IndexedDB workspace database. */
const LEGACY_IDB_STORES = ["metadata", "journal", "data"] as const;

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
  const legacy = await probeOpfsChildDirectory(opfs, legacyOpfsDirectoryName(workspace), signal);
  if (!legacy || !(await probeOpfsChildDirectory(legacy, "metadata", signal))) return;
  throw new UnsupportedFormatError(
    `OPFS workspace "${workspace}" uses the legacy Waffle fs format; expected waffle-diskfs-v1`,
  );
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
