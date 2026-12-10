import { sameInode } from "../../core/fd-reopen.js";
import {
  FilesystemError,
  retainCooperativePath,
  type CooperativePath,
  type CooperativePathLease,
  type CooperativeResolveOptions,
  type FileHandle,
  type FileStat,
  type FileSystem,
  type ResolvedPath,
} from "../../core/filesystem.js";
import { resolvePath } from "../../core/embedder-paths.js";
import { dirname, normalize } from "../../core/path.js";
import { canonical, splitParentAndLeaf } from "./adapter-helpers.js";
import { NodeKinds } from "../../core/node-kinds.js";
import {
  descriptorForName,
  SyntheticKind,
  SyntheticName,
  stdioFdForName,
} from "../../core/synthetic-names.js";
import { servedSyntheticFile, SyntheticDirectory } from "../../core/synthetic-files.js";

const VIRTUAL_DIRECTORIES: readonly string[] = [
  "/dev",
  "/dev/fd",
  "/proc",
  "/proc/self",
  "/proc/self/fd",
];
const MAX_SYMLINK_EXPANSIONS = 40;
const MAX_LOGICAL_FD = 0xffff_ffff;

interface WalkEntry {
  readonly prefix: string | undefined;
  readonly kind: FileStat["kind"] | "missing";
  /** Symlink-free path relative to `/` (`""` for root); undefined for synthetic virtual dirs. */
  readonly relPath?: string;
  readonly syntheticEtc?: true;
}

interface DirIdentity {
  readonly relPath: string;
  readonly dev: number | undefined;
  readonly ino: number;
}

interface ReservedParents {
  dev?: DirIdentity;
  devFd?: DirIdentity;
  procFd?: DirIdentity;
  etc?: DirIdentity;
}

/** Direct logical alias spelling without `..`, trailing slash, or symlink hops. */
function directLogicalAlias(path: string): number | undefined {
  const parts = path.split("/");
  const last = parts[parts.length - 1];
  if (!last || last === "." || last === ".." || parts.includes("..")) return undefined;
  const normalized = parts.filter((part) => part && part !== ".").join("/");
  if (normalized === `dev/${last}`) return stdioFdForName(last);
  if (normalized === `dev/fd/${last}` || normalized === `proc/self/fd/${last}`) {
    return descriptorForName(last);
  }
  return undefined;
}

/**
 * Resolve a physical reserved directory (`dev`, `dev/fd`, `proc/self/fd`, `etc`) without
 * following user symlinks, allowing only procfs's own `/proc/self` link. A symlink such as
 * `/dev/fd -> /names` therefore never classifies `/names` as a reserved descriptor directory.
 */
function resolveReservedDir(
  fs: FileSystem,
  root: FileHandle,
  parts: readonly string[],
): DirIdentity | undefined {
  let relPath = "";
  let lastStat: FileStat | undefined;
  for (const part of parts) {
    const nextRel = relPath ? `${relPath}/${part}` : part;
    const found = resolvePath(fs, root, nextRel, false, true);
    if (typeof found === "number" || found.node === undefined) return undefined;
    const stat = fs.stat(found.node);
    if (stat.kind === NodeKinds.SYMLINK) {
      if (relPath !== "proc" || part !== "self" || !stat.procSelf) return undefined;
      const target = fs.readlink(found.node);
      if (!/^\d+$/.test(target)) return undefined;
      const pidRel = `proc/${target}`;
      const pidFound = resolvePath(fs, root, pidRel, false, true);
      if (typeof pidFound === "number" || pidFound.node === undefined) return undefined;
      const pidStat = fs.stat(pidFound.node);
      if (pidStat.kind !== NodeKinds.DIRECTORY) return undefined;
      relPath = pidRel;
      lastStat = pidStat;
      continue;
    }
    if (stat.kind !== NodeKinds.DIRECTORY) return undefined;
    relPath = nextRel;
    lastStat = stat;
  }
  return lastStat ? { relPath, dev: lastStat.dev, ino: lastStat.ino } : undefined;
}

function checkDirectorySearch(fs: FileSystem, root: FileHandle, entry: WalkEntry): number {
  if (entry.kind !== NodeKinds.DIRECTORY) return 54;
  if (entry.relPath === undefined) return 0;
  const target = entry.relPath === "" ? "." : `${entry.relPath}/.`;
  const result = resolvePath(fs, root, target, false, true);
  return typeof result === "number" ? result : 0;
}

function isVirtualDirectory(prefix: string | undefined): boolean {
  if (prefix === undefined) return false;
  return VIRTUAL_DIRECTORIES.includes(prefix) || prefix === SyntheticDirectory.PATH;
}

function isReservedPrefix(normPath: string): boolean {
  return (
    normPath === "/dev" ||
    normPath.startsWith("/dev/") ||
    normPath === "/proc" ||
    normPath.startsWith("/proc/") ||
    normPath === SyntheticDirectory.PATH ||
    normPath.startsWith(`${SyntheticDirectory.PATH}/`)
  );
}

type PinnedDir =
  | { readonly ok: true; readonly handle: FileHandle }
  | { readonly ok: false; readonly errno: number };

/**
 * Pin a directory relative to `/` onto a kernel `O_SEARCH` descriptor before resolving a leaf
 * inside it so concurrent renames cannot redirect a subsequent `O_CREAT` into a replacement.
 */
function openSearchDir(fs: FileSystem, rootHandle: FileHandle, relPath: string): PinnedDir {
  if (relPath === "") return { ok: true, handle: rootHandle };
  const dot = resolvePath(fs, rootHandle, `${relPath}/.`, false, true);
  if (typeof dot === "number") return { ok: false, errno: dot };
  if (dot.node !== undefined) fs.release(dot.node);
  if (dot.parent === undefined) return { ok: false, errno: 44 };
  try {
    fs.retain(dot.parent);
    return { ok: true, handle: dot.parent };
  } catch (error) {
    fs.release(dot.parent);
    return { ok: false, errno: error instanceof FilesystemError ? error.errno : 29 };
  }
}

function retainInode(
  fs: FileSystem,
  resolved: ResolvedPath,
  trailingSlash: boolean,
): CooperativePathLease | number {
  try {
    return retainCooperativePath(fs, { kind: "inode", ...resolved, trailingSlash });
  } catch (error) {
    return error instanceof FilesystemError ? error.errno : 29;
  }
}

function ttyDeviceLease(
  stat: FileStat,
  trailingSlash: boolean,
): CooperativePathLease | number | undefined {
  if (!stat.ttyDevice) return undefined;
  if (trailingSlash) return 54;
  return {
    result: {
      kind: "tty-device",
      device: stat.ttyDevice,
      ...(stat.mode !== undefined ? { mode: stat.mode } : {}),
    },
    release() {},
  };
}

function resolvePinnedLeaf(
  fs: FileSystem,
  rootHandle: FileHandle,
  parentRel: string,
  leaf: string,
  trailingSlash: boolean,
): CooperativePathLease | number {
  const pinned = openSearchDir(fs, rootHandle, parentRel);
  if (!pinned.ok) return pinned.errno;
  try {
    const resolved = resolvePath(fs, pinned.handle, leaf, false, true);
    if (typeof resolved === "number") return resolved;
    if (resolved.node !== undefined) {
      const ttyLease = ttyDeviceLease(fs.stat(resolved.node), trailingSlash);
      if (ttyLease !== undefined) return ttyLease;
    }
    return retainInode(fs, resolved, trailingSlash);
  } finally {
    if (pinned.handle !== rootHandle) fs.release(pinned.handle);
  }
}

/**
 * Single-call fast path when `path` is symlink-free and cannot touch `/dev`, `/proc`, or `/etc`.
 * Pins the parent directory via `O_SEARCH` and verifies its canonical realpath before looking up
 * the leaf inside that pinned descriptor.
 */
function tryOrdinaryFastPath(
  fs: FileSystem,
  rootHandle: FileHandle,
  path: string,
  followFinal: boolean,
  options: CooperativeResolveOptions,
): CooperativePathLease | number | undefined {
  if (options.expectedAlias !== null || path.includes("..")) return undefined;
  const norm = normalize(`/${path}`);
  if (isReservedPrefix(norm)) return undefined;
  const { leaf, trailingSlash, terminalDot } = splitParentAndLeaf(path);
  const parentLex = terminalDot ? norm : dirname(norm);
  const parentRel = parentLex === "/" ? "" : parentLex.slice(1);
  const pinned = openSearchDir(fs, rootHandle, parentRel);
  if (!pinned.ok) return undefined;
  try {
    if (parentRel !== "" && fs.realpath(pinned.handle, ".", true) !== parentLex) return undefined;
    const raw = resolvePath(fs, pinned.handle, leaf, false, true);
    if (typeof raw === "number") return undefined;
    const stat = raw.node === undefined ? undefined : fs.stat(raw.node);
    const kind = stat?.kind;
    if (stat?.ttyDevice) return undefined;
    if (kind === NodeKinds.SYMLINK && (followFinal || trailingSlash)) return undefined;
    if (trailingSlash && kind !== undefined && kind !== NodeKinds.DIRECTORY) return undefined;
    return retainInode(fs, raw, trailingSlash);
  } finally {
    if (pinned.handle !== rootHandle) fs.release(pinned.handle);
  }
}

class CooperativeWalk {
  private current: WalkEntry;
  private readonly parents: WalkEntry[] = [];
  private readonly reserved: ReservedParents = {};
  private reservedLoaded = false;
  private pending: string[];
  private offset = 0;
  private expansions = 0;
  private expandedLink = false;
  private readonly direct: number | undefined;

  constructor(
    private readonly fs: FileSystem,
    private readonly rootHandle: FileHandle,
    private readonly root: WalkEntry,
    path: string,
    private readonly followFinal: boolean,
    private readonly options: CooperativeResolveOptions,
  ) {
    this.current = root;
    this.pending = path.split("/");
    this.direct = directLogicalAlias(path);
  }

  run(): CooperativePathLease | number {
    while (this.offset < this.pending.length) {
      const stop = this.step(this.pending[this.offset++]!);
      if (stop !== undefined) return stop;
    }
    return this.finish();
  }

  private final(): boolean {
    return !this.pending.slice(this.offset).some(Boolean);
  }

  private trailing(): boolean {
    return this.pending[this.pending.length - 1] === "";
  }

  private loadReserved(): ReservedParents {
    if (this.reservedLoaded) return this.reserved;
    this.reservedLoaded = true;
    this.reserved.dev = resolveReservedDir(this.fs, this.rootHandle, ["dev"]);
    this.reserved.devFd = resolveReservedDir(this.fs, this.rootHandle, ["dev", "fd"]);
    this.reserved.procFd = resolveReservedDir(this.fs, this.rootHandle, ["proc", "self", "fd"]);
    this.reserved.etc = resolveReservedDir(this.fs, this.rootHandle, [SyntheticDirectory.NAME]);
    return this.reserved;
  }

  private matchesIdentity(identity: DirIdentity | undefined): boolean {
    if (!identity || this.current.relPath === undefined) return false;
    if (this.current.relPath === identity.relPath) return true;
    const found = resolvePath(this.fs, this.rootHandle, this.current.relPath || ".", false, true);
    if (typeof found === "number" || found.node === undefined) return false;
    const stat = this.fs.stat(found.node);
    return stat.ino === identity.ino && stat.dev === identity.dev;
  }

  private step(part: string): CooperativePathLease | number | undefined {
    if (!part) return undefined;
    const searchErr = checkDirectorySearch(this.fs, this.rootHandle, this.current);
    if (searchErr) return searchErr;
    const etcEntry =
      part === "." || servedSyntheticFile(part, this.options.machineId) !== undefined;
    if (this.current.syntheticEtc && !etcEntry) return 44;
    if (part === ".") return undefined;
    if (part === "..") return this.up();
    const special = this.matchReserved(part);
    if (special !== undefined) return special;
    return this.stepPhysical(part);
  }

  private matchReserved(part: string): CooperativePathLease | number | undefined {
    const dev = this.isDevParent();
    if (dev && part === SyntheticName.NULL)
      return this.finishNonAlias({ kind: SyntheticName.NULL });
    if (dev) {
      const stdio = stdioFdForName(part);
      if (stdio !== undefined) return this.finishAlias(stdio);
    }
    const fd = this.isFdParent() ? descriptorForName(part) : undefined;
    if (fd !== undefined) return this.finishAlias(fd);
    return undefined;
  }

  private isDevParent(): boolean {
    return this.current.prefix === "/dev" || this.matchesIdentity(this.loadReserved().dev);
  }

  private isFdParent(): boolean {
    if (this.current.prefix === "/dev/fd" || this.current.prefix === "/proc/self/fd") return true;
    const reserved = this.loadReserved();
    return this.matchesIdentity(reserved.devFd) || this.matchesIdentity(reserved.procFd);
  }

  private isEtcParent(): boolean {
    return (
      this.current.prefix === SyntheticDirectory.PATH ||
      this.matchesIdentity(this.loadReserved().etc)
    );
  }

  /** The synthetic file a missing `part` of `/etc` names, when the root serves it. */
  private syntheticFile(part: string): CooperativePathLease | number | undefined {
    const file = servedSyntheticFile(part, this.options.machineId);
    if (file === undefined || !this.isEtcParent()) return undefined;
    return this.finishNonAlias({ kind: SyntheticKind.SYNTHETIC_FILE, file });
  }

  private finishAlias(logical: number): CooperativePathLease | number {
    if (!this.final() || this.trailing()) return 54;
    if (logical > MAX_LOGICAL_FD) return 44;
    if (this.expandedLink || logical !== this.direct || logical !== this.options.expectedAlias) {
      return 76;
    }
    return retainCooperativePath(this.fs, { kind: "alias", logical });
  }

  private finishNonAlias(
    endpoint: Extract<CooperativePath, { readonly kind: "null" | "synthetic-file" }>,
  ): CooperativePathLease | number {
    if (!this.final() || this.trailing()) return 54;
    if (this.options.expectedAlias !== null) return 76;
    return retainCooperativePath(this.fs, endpoint);
  }

  private stepPhysical(part: string): CooperativePathLease | number | undefined {
    const nextPrefix =
      this.current.prefix === undefined ? undefined : `${this.current.prefix}/${part}`;
    if (this.current.relPath === undefined) return this.stepMissing(nextPrefix, part);
    if (this.final()) return this.stepFinalPhysical(part);
    const childRel = this.current.relPath === "" ? part : `${this.current.relPath}/${part}`;
    const resolved = resolvePath(this.fs, this.rootHandle, childRel, false, true);
    if (typeof resolved === "number") return resolved;
    if (resolved.node !== undefined) return this.stepNode(nextPrefix, childRel, resolved);
    return this.stepMissing(nextPrefix, part);
  }

  private stepFinalPhysical(part: string): CooperativePathLease | number | undefined {
    const pinned = openSearchDir(this.fs, this.rootHandle, this.current.relPath!);
    if (!pinned.ok) return pinned.errno;
    try {
      return this.resolveFinalInPinned(pinned.handle, part);
    } finally {
      if (pinned.handle !== this.rootHandle) this.fs.release(pinned.handle);
    }
  }

  private resolveFinalInPinned(
    pinned: FileHandle,
    part: string,
  ): CooperativePathLease | number | undefined {
    if (this.current.relPath) {
      const real = this.fs.realpath(pinned, ".", true);
      if (
        typeof real === "string" &&
        isReservedPrefix(real) &&
        !isReservedPrefix(`/${this.current.relPath}`)
      ) {
        return 76;
      }
    }
    const resolved = resolvePath(this.fs, pinned, part, false, true);
    if (typeof resolved === "number") return resolved;
    if (resolved.node === undefined) return this.finishFinalMissing(part, resolved);
    const stat = this.fs.stat(resolved.node);
    if (stat.kind === NodeKinds.SYMLINK) return this.stepFinalSymlink(resolved.node, resolved);
    if (this.trailing() && stat.kind !== NodeKinds.DIRECTORY) return 54;
    if (this.options.expectedAlias !== null) return 76;
    const ttyLease = ttyDeviceLease(stat, this.trailing());
    if (ttyLease !== undefined) return ttyLease;
    return retainInode(this.fs, resolved, this.trailing());
  }

  private finishFinalMissing(part: string, resolved: ResolvedPath): CooperativePathLease | number {
    const synthetic = this.syntheticFile(part);
    if (synthetic !== undefined) return synthetic;
    if (this.options.expectedAlias !== null) return 76;
    return retainInode(this.fs, resolved, this.trailing());
  }

  private stepFinalSymlink(
    link: FileHandle,
    resolved: ResolvedPath,
  ): CooperativePathLease | number | undefined {
    if (!this.followFinal) {
      if (this.trailing()) return 54;
      if (this.options.expectedAlias !== null) return 76;
      return retainInode(this.fs, resolved, false);
    }
    return this.expandSymlink(link);
  }

  private stepNode(
    prefix: string | undefined,
    childRel: string,
    resolved: ResolvedPath,
  ): CooperativePathLease | number | undefined {
    const node = resolved.node!;
    const stat = this.fs.stat(node);
    if (stat.kind === NodeKinds.SYMLINK) return this.stepSymlink(prefix, node, stat);
    this.parents.push(this.current);
    this.current = { prefix, kind: stat.kind, relPath: childRel };
    return undefined;
  }

  private stepSymlink(
    prefix: string | undefined,
    link: FileHandle,
    stat: FileStat,
  ): CooperativePathLease | number | undefined {
    if (prefix === "/proc/self" && stat.procSelf && !this.final()) {
      const procSelf = this.stepProcSelf(link);
      if (procSelf !== undefined) return procSelf === 0 ? undefined : procSelf;
    }
    return this.expandSymlink(link);
  }

  private expandSymlink(link: FileHandle): number | undefined {
    if (++this.expansions > MAX_SYMLINK_EXPANSIONS) return 32;
    const target = this.fs.readlink(link);
    if (!target) return 44;
    this.expandedLink = true;
    const rest = this.pending.slice(this.offset);
    if (target.startsWith("/")) this.restart(this.root);
    this.pending = target.split("/").concat(rest);
    this.offset = 0;
    return undefined;
  }

  /**
   * Procfs represents `/proc/self` as a symlink to `<pid>`. Stepping through it preserves the
   * logical `/proc/self` prefix without counting it as a user symlink so `proc/self/fd/N` stays
   * a direct alias.
   */
  private stepProcSelf(link: FileHandle): number | undefined {
    if (this.current.relPath === undefined) return undefined;
    if (this.expansions >= MAX_SYMLINK_EXPANSIONS) return 32;
    const target = this.fs.readlink(link);
    if (!/^\d+$/.test(target)) return undefined;
    const pidRel = `${this.current.relPath}/${target}`;
    const pidDir = resolvePath(this.fs, this.rootHandle, pidRel, false, true);
    if (typeof pidDir === "number" || pidDir.node === undefined) return undefined;
    if (this.fs.stat(pidDir.node).kind !== NodeKinds.DIRECTORY) return undefined;
    this.expansions++;
    this.parents.push(this.current);
    this.current = { prefix: "/proc/self", kind: NodeKinds.DIRECTORY, relPath: pidRel };
    return 0;
  }

  private stepMissing(
    prefix: string | undefined,
    part: string,
  ): CooperativePathLease | number | undefined {
    const synthetic = this.syntheticFile(part);
    if (synthetic !== undefined) return synthetic;
    if (!this.final() && isVirtualDirectory(prefix)) {
      this.parents.push(this.current);
      this.current = {
        prefix,
        kind: NodeKinds.DIRECTORY,
        ...(prefix === SyntheticDirectory.PATH ? { syntheticEtc: true as const } : {}),
      };
      return undefined;
    }
    return 44;
  }

  private restart(entry: WalkEntry): void {
    this.current = entry;
    this.parents.length = 0;
  }

  private up(): number | undefined {
    if (this.current.prefix === "") {
      this.restart(this.root);
      return undefined;
    }
    const parent = this.parents.pop();
    if (parent) {
      this.current = parent;
      return undefined;
    }
    this.restart(this.root);
    return undefined;
  }

  private finish(): CooperativePathLease | number {
    const trailing = this.trailing();
    if (trailing && this.current.kind !== NodeKinds.DIRECTORY) return 54;
    if (this.options.expectedAlias !== null) return 76;
    if (this.current.relPath === undefined) return 44;
    if (this.current.relPath === "") {
      return resolvePinnedLeaf(this.fs, this.rootHandle, "", ".", trailing);
    }
    const { parent, leaf } = splitParentAndLeaf(this.current.relPath);
    return resolvePinnedLeaf(this.fs, this.rootHandle, parent, leaf, trailing);
  }
}

/**
 * Guarded lookup for `runtime_fs.path_open_cooperative` (see `docs/host-abi.md`).
 * Uses a symlink-verified fast path for ordinary paths and a handle-free component walker
 * for descriptor aliases, `/dev/null`, the synthetic `/etc` files, and symlink targets.
 */
export function resolveCooperativePath(
  fs: FileSystem,
  directory: FileHandle,
  path: string,
  followFinal: boolean,
  options: CooperativeResolveOptions,
): CooperativePathLease | number {
  if (!canonical(path) || path.length === 0) return 28;
  const rootHandle = fs.preopen("/");
  if (path.startsWith("/") || !sameInode(fs, directory, rootHandle)) return 76;
  const fast = tryOrdinaryFastPath(fs, rootHandle, path, followFinal, options);
  if (fast !== undefined) return fast;
  const rootEntry: WalkEntry = { prefix: "", kind: NodeKinds.DIRECTORY, relPath: "" };
  return new CooperativeWalk(fs, rootHandle, rootEntry, path, followFinal, options).run();
}
