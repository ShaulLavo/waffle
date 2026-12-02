import type { ResolvedEntry } from "../../browser/shared-fs.js";
import type { VfsError } from "../vfs.js";

export interface StoredWorkspaceSelection {
  readonly mode: "fast";
  readonly name: string;
}

interface IdleOptions {
  readonly signal?: AbortSignal;
  /** Time allowed for inspection before returning "busy". Native work may still be settling. */
  readonly openTimeoutMs?: number;
}

export type OpenIdleWorkspaceOptions = IdleOptions &
  (
    | { readonly writable?: false; readonly create?: false }
    | {
        readonly writable: true;
        readonly create?: false | "new";
        /** Defaults to "all" (checks same-name OPFS). Use "indexeddb" for IndexedDB-only callers. */
        readonly scope?: "indexeddb" | "all";
      }
  );

export type OpenIdleWorkspaceResult<W extends boolean = false> =
  | "busy"
  | "missing"
  | "exists"
  | { readonly status: "unreadable"; readonly error: VfsError }
  | (W extends true ? WritableIdleWorkspace : IdleWorkspace);

export interface DeleteWorkspaceOptions extends IdleOptions {
  /** Runs under the exclusive claims before either store is deleted. */
  readonly beforeDelete?: () => void | Promise<void>;
  /** Defaults to "all" (removes IndexedDB and same-name OPFS). Use "indexeddb" for IndexedDB-only callers. */
  readonly scope?: "indexeddb" | "all";
}

export interface DeleteUnreadableOptions extends IdleOptions {
  /** Defaults to IndexedDB only. "all" also removes same-name OPFS before queuing IndexedDB. */
  readonly scope?: "indexeddb" | "all";
}

type Removed = "deleted" | "missing";
export interface QueuedWorkspaceDeletion<T extends Removed = Removed> {
  readonly status: "queued";
  /** Settles after the browser finishes deletion and Waffle releases the claims. */
  readonly settled: Promise<T>;
}
export type DeleteWorkspaceResult = Removed | "busy" | QueuedWorkspaceDeletion;
export type DeleteUnreadableResult = DeleteWorkspaceResult | "readable";
export type IdleDeleteResult = "deleted" | QueuedWorkspaceDeletion<"deleted">;

export interface IdleWorkspace {
  readonly status: "open";
  readonly name: string;
  readFile(path: string, options?: IdleWorkspaceReadOptions): Promise<Uint8Array | undefined>;
  readText(path: string): Promise<string | undefined>;
  list(path: string): Promise<readonly StoredWorkspaceEntry[]>;
  listFiles(path: string): Promise<string[]>;
  walk(path?: string, options?: IdleWorkspaceWalkOptions): IdleWorkspaceWalk;
  /** Closes the handle and deletes IndexedDB under the existing claim. */
  evict(): Promise<IdleDeleteResult>;
  close(): Promise<void>;
}

export interface WritableIdleWorkspace extends IdleWorkspace {
  resolvePath(path: string): Promise<ResolvedEntry | undefined>;
  mkdirp(path: string): Promise<void>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  writeFiles(files: Readonly<Record<string, string | Uint8Array>>): Promise<void>;
  remove(path: string): Promise<boolean>;
  flush(): Promise<void>;
  /** Rolls back a create-new handle under its existing claims, even after the opening signal aborts. */
  delete(options?: Omit<DeleteWorkspaceOptions, "scope">): Promise<IdleDeleteResult>;
}

export interface StoredWorkspaceEntry {
  readonly path: string;
  readonly kind: "file" | "dir" | "symlink" | "socket";
  readonly ino: number;
  readonly nlink: number;
  readonly mode: number;
  readonly size: number;
  readonly mtime: number;
  readonly target?: string;
}
export interface IdleWorkspacePage {
  readonly entries: readonly StoredWorkspaceEntry[];
  readonly done: boolean;
}
export interface IdleWorkspaceWalk {
  next(): Promise<IdleWorkspacePage>;
  close(): Promise<void>;
}
export interface IdleWorkspaceReadOptions {
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}
export interface IdleWorkspaceWalkOptions {
  readonly signal?: AbortSignal;
  readonly ignoreRoots?: readonly string[];
}

export interface WorkspaceRecoveryOptions extends IdleOptions {
  /** Receives structured-clone records in storage order. A sink failure aborts the export. */
  readonly write: (record: WorkspaceRecoveryRecord) => void | Promise<void>;
}

/** @public Raw schema or value from a recovery export. */
export type WorkspaceRecoveryRecord =
  | { readonly kind: "database"; readonly name: string; readonly version: number }
  | {
      readonly kind: "store";
      readonly name: string;
      readonly keyPath: string | string[] | null;
      readonly autoIncrement: boolean;
      readonly indexes: readonly {
        readonly name: string;
        readonly keyPath: string | string[];
        readonly multiEntry: boolean;
        readonly unique: boolean;
      }[];
    }
  | {
      readonly kind: "record";
      readonly store: string;
      readonly key: IDBValidKey;
      readonly value: unknown;
    };

export type WorkspaceRecoveryResult = "exported" | "missing" | "busy" | "readable";

function checkMode(mode: "fast"): void {
  if (mode !== "fast") throw new TypeError("Stored workspaces require fast mode");
}

function checkSelection(selection: StoredWorkspaceSelection): void {
  checkMode(selection.mode);
  if (typeof selection.name !== "string" || !selection.name)
    throw new TypeError("A stored workspace needs a name");
}

function checkScope(
  scope: "indexeddb" | "all" | undefined,
  fallback: "indexeddb" | "all",
): "indexeddb" | "all" {
  if (scope === undefined) return fallback;
  if (scope !== "indexeddb" && scope !== "all")
    throw new TypeError("Workspace storage scope must be indexeddb or all");
  return scope;
}

/** @public Lists saved Fast workspace names, including unreadable databases and candidates
 * whose native open is blocked. Opening or deleting a candidate verifies ownership separately. */
export async function listWorkspaceNames(mode: "fast"): Promise<string[]> {
  checkMode(mode);
  const { discoverNames } = await import("./idle-database.js");
  return discoverNames();
}

/** @public Lists readable Fast workspaces that can be inspected while idle. */
export async function storedWorkspaces(mode: "fast"): Promise<string[]> {
  const names: string[] = [];
  for (const name of await listWorkspaceNames(mode)) {
    const result = await openIdleWorkspace({ mode, name });
    if (typeof result !== "object" || result.status !== "open") continue;
    await result.close();
    names.push(name);
  }
  return names;
}

export function openIdleWorkspace(
  selection: StoredWorkspaceSelection,
  options: OpenIdleWorkspaceOptions & { readonly writable: true },
): Promise<OpenIdleWorkspaceResult<true>>;
export function openIdleWorkspace(
  selection: StoredWorkspaceSelection,
  options?: OpenIdleWorkspaceOptions & { readonly writable?: false },
): Promise<OpenIdleWorkspaceResult>;
export function openIdleWorkspace(
  selection: StoredWorkspaceSelection,
  options: OpenIdleWorkspaceOptions,
): Promise<OpenIdleWorkspaceResult<boolean>>;
export async function openIdleWorkspace(
  selection: StoredWorkspaceSelection,
  options: OpenIdleWorkspaceOptions = {},
): Promise<OpenIdleWorkspaceResult<boolean>> {
  checkSelection(selection);
  const { name } = selection;
  const { writable, create, signal, openTimeoutMs } = options;
  if (create === "new" && writable !== true)
    throw new TypeError("Creating a workspace requires a writable handle");
  const snapshot: OpenIdleWorkspaceOptions = writable
    ? { writable: true, create, scope: checkScope(options.scope, "all"), signal, openTimeoutMs }
    : { writable: false, create: false, signal, openTimeoutMs };
  signal?.throwIfAborted();
  const { openIdle } = await import("../idle-owner.js");
  return openIdle(name, snapshot);
}

export async function deleteWorkspace(
  selection: StoredWorkspaceSelection,
  options: DeleteWorkspaceOptions = {},
): Promise<DeleteWorkspaceResult> {
  checkSelection(selection);
  const { name } = selection;
  const { beforeDelete, signal, openTimeoutMs } = options;
  const scope = checkScope(options.scope, "all");
  signal?.throwIfAborted();
  const { deleteIdle } = await import("./idle-maintenance.js");
  return deleteIdle(name, { beforeDelete, signal, openTimeoutMs, scope });
}

/** @public Resets a workspace only if validation under the claim still finds it unreadable. */
export async function deleteUnreadableWorkspace(
  selection: StoredWorkspaceSelection,
  options: DeleteUnreadableOptions = {},
): Promise<DeleteUnreadableResult> {
  checkSelection(selection);
  const { name } = selection;
  const { signal, openTimeoutMs } = options;
  const scope = checkScope(options.scope, "indexeddb");
  signal?.throwIfAborted();
  const { deleteIdle } = await import("./idle-maintenance.js");
  return deleteIdle(name, { signal, openTimeoutMs, scope, unreadableOnly: true });
}

/** @public Exports raw IndexedDB records from an unreadable workspace without repairing or deleting them. */
export async function exportWorkspaceRecovery(
  selection: StoredWorkspaceSelection,
  options: WorkspaceRecoveryOptions,
): Promise<WorkspaceRecoveryResult> {
  checkSelection(selection);
  options.signal?.throwIfAborted();
  const { exportIdleRecovery } = await import("./idle-recovery.js");
  return exportIdleRecovery(selection.name, options);
}
