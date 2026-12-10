import {
  RIGHT_FD_READ as READ,
  RIGHT_FD_WRITE as WRITE,
  RIGHT_PATH_OPEN as PATH_OPEN,
  RIGHT_PATH_FILESTAT_SET_SIZE as PATH_RESIZE,
  resolveFileAliasModeRights,
  resolveNonFileAliasRights,
} from "./rights.js";
import { EBADF, ENOTSUP } from "./control/errno.js";
import type { Descriptor, DescriptorTable } from "./descriptors.js";
import { createSyntheticFile } from "./devices.js";
import { resolvePath } from "./embedder-paths.js";
import type {
  FileStat,
  FileSystem,
  LockWaitControl,
  ResolvedPath,
  RetainIntent,
  TtyDeviceIdentity,
  WasiGrantRequest,
} from "./filesystem.js";
import { releaseOriginOfd } from "./open-file.js";
import { normalize } from "./path.js";
import {
  descriptorFlagError,
  FDFLAG_APPEND,
  FDFLAG_DSYNC,
  FDFLAG_NONBLOCK,
  FDFLAG_RSYNC,
  FDFLAG_SYNC,
} from "./fd-flags.js";
import { NodeKinds } from "./node-kinds.js";
import { O_CREAT, O_DIRECTORY, O_EXCL, O_TRUNC, PREVIEW1_OFLAGS } from "./wasi/preview1-flags.js";
import { OpenAccess } from "./open-access.js";
import { SyntheticName } from "./synthetic-names.js";
import {
  mentionsSyntheticFile,
  servedSyntheticFile,
  SyntheticDirectory,
  type SyntheticFileName,
} from "./synthetic-files.js";

export function retainIntent(
  base: bigint,
  fdflags: number,
  forceWrite = false,
): RetainIntent | undefined {
  const read = (base & READ) !== 0n;
  const write = (base & WRITE) !== 0n || forceWrite;
  const append = (fdflags & FDFLAG_APPEND) !== 0;
  const sync = (fdflags & (FDFLAG_DSYNC | FDFLAG_RSYNC | FDFLAG_SYNC)) !== 0;
  const nonblock = (fdflags & FDFLAG_NONBLOCK) !== 0;
  if (!read && !write) {
    if (!append && !sync && !nonblock) return undefined;
    return { append, sync, nonblock };
  }
  let access: NonNullable<RetainIntent["access"]> = OpenAccess.READ;
  if (read && write) access = OpenAccess.READWRITE;
  else if (write) access = OpenAccess.WRITE;
  return { access, append, sync, nonblock };
}

export type DescriptorPath =
  | { source: number }
  | { device: "null" }
  | { syntheticFile: SyntheticFileName }
  | { ttyDevice: TtyDeviceIdentity; readonly mode?: number }
  | { resolved: ResolvedPath };

function resolveNonFileRights(
  source: Descriptor,
  base: bigint,
  inheriting: bigint,
  intersectCapabilities: boolean,
  accessMask: bigint,
): { readonly base: bigint; readonly inheriting: bigint } | number {
  return resolveNonFileAliasRights(
    source.rightsBase,
    source.rightsInheriting,
    base,
    inheriting,
    intersectCapabilities,
    accessMask,
  );
}

/** Open the inode again, not its old pathname. Negative results are WASI errno. */
export function reopenDescriptor(
  table: DescriptorTable,
  fs: FileSystem,
  fd: number,
  oflags: number,
  fdflags: number,
  base: bigint,
  inheriting = 0n,
  intersectCapabilities = false,
): number {
  const source = table.get(fd);
  if (!source) return -8;
  if (oflags & ~PREVIEW1_OFLAGS || oflags & (O_CREAT | O_EXCL)) return -28;
  const invalidFlags = descriptorFlagError(fdflags);
  if (invalidFlags) return -invalidFlags;
  base = BigInt.asUintN(64, base);
  inheriting = BigInt.asUintN(64, inheriting);
  if (source.resource.kind === NodeKinds.DEVICE && source.resource.virtualFile) {
    if (oflags & O_DIRECTORY) return -54;
    if ((oflags & O_TRUNC) !== 0 || (base & WRITE) !== 0n) return -2;
    const rights = resolveNonFileRights(
      source,
      base,
      inheriting,
      intersectCapabilities,
      READ | WRITE,
    );
    if (typeof rights === "number") return rights;
    const { file, text } = source.resource.virtualFile;
    return table.open(createSyntheticFile(file, text, fdflags), rights.base, rights.inheriting);
  }
  if (source.resource.kind !== NodeKinds.FILE) {
    if (oflags & O_DIRECTORY && source.resource.kind !== NodeKinds.DIRECTORY) return -54;
    if (oflags & O_TRUNC && source.resource.kind === NodeKinds.DIRECTORY) return -31;
    const access = source.resource.kind === NodeKinds.DIRECTORY ? WRITE : READ | WRITE;
    const rights = resolveNonFileRights(source, base, inheriting, intersectCapabilities, access);
    if (typeof rights === "number") return rights;
    return table.addAlias(source, {
      rightsBase: rights.base,
      rightsInheriting: rights.inheriting,
    });
  }
  if (oflags & O_DIRECTORY) return -54;
  const root = table.rootPreopen();
  if (!root || !(root.rightsBase & PATH_OPEN)) return -76;
  if ((base & root.rightsInheriting) !== base) return -76;
  if ((inheriting & root.rightsInheriting) !== inheriting) return -76;
  const modeRights = resolveFileAliasModeRights(
    source.rightsBase,
    source.rightsInheriting,
    base,
    inheriting,
    intersectCapabilities,
  );
  if (typeof modeRights === "number") return modeRights;
  base = modeRights.base;
  inheriting = modeRights.inheriting;
  if (oflags & O_TRUNC && !(root.rightsBase & PATH_RESIZE)) return -76;
  const authority = root.resource.kind === NodeKinds.DIRECTORY ? root.resource.handle : undefined;
  const grant = { base, inheriting, authority };
  return reopenInode(table, fs, source.resource.handle, oflags, fdflags, grant);
}

/** Reopen an existing file handle as a fresh independent open file description. */
function reopenInode(
  table: DescriptorTable,
  fs: FileSystem,
  sourceHandle: number,
  oflags: number,
  fdflags: number,
  grant: WasiGrantRequest,
): number {
  if (!fs.reopen) return openInode(table, fs, sourceHandle, NodeKinds.FILE, oflags, fdflags, grant);
  const { base, inheriting } = grant;
  const stat = fs.stat(sourceHandle);
  if (stat.kind === NodeKinds.SOCKET) return -60;
  if (deniesAccess(fs, sourceHandle, base)) return -2;
  if (oflags & O_DIRECTORY) return -54;
  // Linux ignores O_TRUNC on anything but a regular file, such as a FIFO.
  const truncate = (oflags & O_TRUNC) !== 0 && stat.kind === NodeKinds.FILE;
  const handle = fs.reopen(sourceHandle, { ...retainIntent(base, fdflags, truncate), grant });
  let owned = false;
  try {
    if (truncate) {
      const error = fs.resize(handle, 0n, true);
      if (error) return -error;
    }
    const resource = {
      kind: "file" as const,
      handle,
      append: (fdflags & FDFLAG_APPEND) !== 0,
      fdflags,
    };
    const fd = table.open(resource, base, inheriting, () => releaseOriginOfd(fs, resource));
    owned = true;
    return fd;
  } finally {
    if (!owned) fs.release(handle);
  }
}

/** A new open description owns its flags, offset and one inode reference. */
export function openInode(
  table: DescriptorTable,
  fs: FileSystem,
  handle: number,
  kind: "file" | "directory",
  oflags: number,
  fdflags: number,
  grant: WasiGrantRequest,
  stat: FileStat = fs.stat(handle),
  opened = false,
  fifoWait?: LockWaitControl,
): number {
  const { base, inheriting } = grant;
  if (stat.kind === NodeKinds.SOCKET) return -60;
  // A filesystem create already decided access, including the creator's right to any new mode.
  if (!opened && deniesAccess(fs, handle, base)) return -2;
  if (oflags & O_DIRECTORY && kind !== NodeKinds.DIRECTORY) return -54;
  if (oflags & O_TRUNC && kind === NodeKinds.DIRECTORY) return -31;
  if (stat.kind === NodeKinds.FIFO) return openFifoEnd(table, fs, handle, fdflags, grant, fifoWait);
  // Linux ignores O_TRUNC on anything but a regular file, such as a FIFO.
  if (oflags & O_TRUNC && stat.kind === NodeKinds.FILE) {
    const error = fs.resize(handle, 0n, true);
    if (error) return -error;
  }
  // A kernel-backed filesystem authorizes these rights against the authority directory's grant.
  const owned = fs.retain(handle, { ...retainIntent(base, fdflags), grant });
  const resource =
    kind === NodeKinds.DIRECTORY
      ? ({ kind, handle: owned } as const)
      : { kind, handle: owned, append: (fdflags & FDFLAG_APPEND) !== 0, fdflags };
  return table.open(resource, base, inheriting, () => releaseOriginOfd(fs, resource));
}

/**
 * A FIFO end is a kernel slot: the kernel opens it, parking until a partner arrives when POSIX says
 * so, and the table adopts the slot as a relayed pipe end. `wait` lets a signal or a job stop reach
 * the parked open. `O_TRUNC` does nothing to a FIFO.
 */
function openFifoEnd(
  table: DescriptorTable,
  fs: FileSystem,
  handle: number,
  fdflags: number,
  grant: WasiGrantRequest,
  wait: LockWaitControl | undefined,
): number {
  if (!fs.openFifo) return -ENOTSUP;
  const fd = fs.openFifo(handle, { ...retainIntent(grant.base, fdflags), grant }, wait);
  if (table.get(fd) !== undefined) return fd;
  table.close(fd);
  return -EBADF;
}

/** Whether the inode's permission bits refuse the access `base` asks for. */
function deniesAccess(fs: FileSystem, handle: number, base: bigint): boolean {
  const access = (base & READ ? 4 : 0) | (base & WRITE ? 2 : 0);
  const permissions = fs.permissions?.(handle);
  return (
    permissions !== undefined && (permissions.accessSupported & access & ~permissions.access) !== 0
  );
}

/** These names are process-local WASI paths, never entries in the shared filesystem. */
function descriptorPath(path: string): number | undefined {
  if (path === "/dev/stdin") return 0;
  if (path === "/dev/stdout") return 1;
  if (path === "/dev/stderr") return 2;
  const match = /^\/(?:dev\/fd|proc\/self\/fd)\/(\d+)$/.exec(path);
  return match ? Number(match[1]) : undefined;
}

function devicePath(path: string): "null" | undefined {
  return path === "/dev/null" ? SyntheticName.NULL : undefined;
}

/** One step of the alias walk. `prefix` is the entry's guest path when the walk knows it, which
 * is what makes virtual names visible below it; entries reached through a descriptor alias or by
 * climbing from a directory descriptor are physical only. `resolved` is the lookup that found it. */
interface PathEntry {
  prefix: string | undefined;
  kind: FileStat["kind"] | "device" | "virtual-file" | "missing";
  /** The synthetic `/etc` file a `virtual-file` entry is. */
  file?: SyntheticFileName;
  handle?: number;
  source?: number;
  resolved?: ResolvedPath;
  syntheticEtc?: true;
}
const virtualDirectories = ["/dev", "/dev/fd", "/proc", "/proc/self", "/proc/self/fd"];

function virtualEntry(table: DescriptorTable, prefix: string): PathEntry | number | undefined {
  const source = descriptorPath(prefix);
  if (source === undefined)
    return devicePath(prefix) === undefined ? undefined : { prefix, kind: "device" };
  const resource = table.get(source)?.resource;
  if (!resource) return 44;
  return {
    prefix,
    source,
    kind: resource.kind === NodeKinds.DIRECTORY ? "directory" : "file",
    handle:
      resource.kind === NodeKinds.DIRECTORY || resource.kind === NodeKinds.FILE
        ? resource.handle
        : undefined,
  };
}

function lookupEntry(
  table: DescriptorTable,
  fs: FileSystem,
  parent: PathEntry,
  name: string,
  hasMachineId: boolean,
): PathEntry | number {
  const prefix =
    parent.prefix === undefined || parent.source !== undefined
      ? undefined
      : `${parent.prefix}/${name}`;
  const virtual = prefix === undefined ? undefined : virtualEntry(table, prefix);
  if (virtual !== undefined) return virtual;
  const path =
    parent.handle === undefined ? undefined : resolvePath(fs, parent.handle, name, false);
  if (typeof path === "number") return path;
  if (path?.node !== undefined)
    return { prefix, handle: path.node, kind: fs.stat(path.node).kind, resolved: path };
  const file =
    parent.prefix === SyntheticDirectory.PATH ? servedSyntheticFile(name, hasMachineId) : undefined;
  if (file !== undefined) return { prefix, kind: "virtual-file", file };
  if (prefix === SyntheticDirectory.PATH)
    return { prefix, kind: NodeKinds.DIRECTORY, syntheticEtc: true };
  if (prefix !== undefined && virtualDirectories.includes(prefix))
    return { prefix, kind: "directory" };
  return path ? { prefix, kind: "missing", resolved: path } : 44;
}

function searchEntry(fs: FileSystem, entry: PathEntry): number {
  if (entry.kind !== NodeKinds.DIRECTORY) return 54;
  if (entry.handle === undefined) return 0;
  const result = resolvePath(fs, entry.handle, ".");
  return typeof result === "number" ? result : 0;
}

/** The device a backend reports beside a mount-local inode number, when it reports one. */
function deviceOf(stat: FileStat): number | undefined {
  return stat.dev;
}

/** Inode numbers are mount-local: two handles name one inode only when device and inode match. */
export function sameInode(fs: FileSystem, a: number, b: number): boolean {
  if (a === b) return true;
  const left = fs.stat(a);
  const right = fs.stat(b);
  const leftIno = left.ino64 ?? BigInt(left.ino);
  const rightIno = right.ino64 ?? BigInt(right.ino);
  return leftIno === rightIno && deviceOf(left) === deviceOf(right);
}

/** The directories whose entry `name` the virtual namespace replaces. */
function shadowedParents(name: string): readonly string[] {
  if (
    name === SyntheticName.NULL ||
    name === SyntheticName.STDIN ||
    name === SyntheticName.STDOUT ||
    name === SyntheticName.STDERR
  )
    return ["dev"];
  return /^\d+$/.test(name) ? ["dev/fd", "proc/self/fd"] : [];
}

/** Whether an ordinary lookup landed on a physical entry that a virtual name replaces, however
 * the path spelled it (through a link, say). */
function virtualShadow(fs: FileSystem, root: number, path: ResolvedPath): boolean {
  if (path.parent === undefined) return false;
  for (const directory of shadowedParents(path.name)) {
    const found = resolvePath(fs, root, directory);
    if (
      typeof found !== "number" &&
      found.node !== undefined &&
      sameInode(fs, found.node, path.parent)
    )
      return true;
  }
  return false;
}

/** The synthetic file a lookup that found nothing names: a served table entry missing from the
 * physical `/etc`, however the path reached that directory. */
function syntheticFileMatch(
  fs: FileSystem,
  root: number,
  resolved: ResolvedPath,
  hasMachineId: boolean,
): { syntheticFile: SyntheticFileName } | number | undefined {
  if (resolved.node !== undefined || resolved.parent === undefined) return undefined;
  const file = servedSyntheticFile(resolved.name, hasMachineId);
  if (file === undefined) return undefined;
  const etc = resolvePath(fs, root, SyntheticDirectory.NAME, true, true);
  if (typeof etc === "number" || etc.node === undefined) return undefined;
  if (!sameInode(fs, etc.node, resolved.parent)) return undefined;
  return resolved.trailingSlash ? 54 : { syntheticFile: file };
}

type FinalLinkPolicy = "follow" | "nofollow" | "exclusive-create";

function resolveOrdinaryPath(
  fs: FileSystem,
  handle: number,
  root: () => number,
  path: string,
  finalLink: FinalLinkPolicy,
  rooted: boolean,
  hasMachineId: boolean,
): DescriptorPath | number | undefined {
  if (path.includes("dev") || path.includes("proc")) {
    const normalized = normalize(path);
    if (descriptorPath(normalized) !== undefined || devicePath(normalized) !== undefined)
      return undefined;
  }
  const resolved = resolvePath(fs, handle, path, finalLink === "follow", rooted);
  if (typeof resolved === "number") return resolved === 44 ? undefined : resolved;
  if (virtualShadow(fs, root(), resolved)) return undefined;
  const syntheticFile = syntheticFileMatch(fs, root(), resolved, hasMachineId);
  if (syntheticFile !== undefined) return syntheticFile;
  return { resolved };
}

/** The target of a link the alias walker meets with `rest` still to walk, or the errno that stops it. */
function followedTarget(
  fs: FileSystem,
  link: number,
  rest: readonly string[],
  finalLink: FinalLinkPolicy,
  expansions: number,
  rooted: boolean,
): string | number {
  const final = !rest.some(Boolean);
  if (final && finalLink !== "follow" && rest[rest.length - 1] === "") return 54;
  if (final && finalLink === "exclusive-create") return 20;
  if (final && finalLink === "nofollow") return 32;
  if (expansions > 40) return 32;
  const target = fs.readlink(link);
  if (!target) return 44;
  return target.startsWith("/") && !rooted ? 63 : target;
}

/** Resolves original components, not normalized text, with one link budget for the whole path. */
class AliasWalk {
  private current: PathEntry;
  private readonly parents: PathEntry[] = [];
  private pending: string[];
  private offset = 0;
  private expansions = 0;
  private dot = false;
  constructor(
    private readonly table: DescriptorTable,
    private readonly fs: FileSystem,
    private readonly root: PathEntry & { handle: number },
    start: PathEntry,
    path: string,
    private readonly finalLink: FinalLinkPolicy,
    private readonly rooted: boolean,
    private readonly hasMachineId: boolean,
  ) {
    this.current = start;
    this.pending = path.split("/");
  }
  run(): DescriptorPath | number | undefined {
    while (this.offset < this.pending.length) {
      const stop = this.step(this.pending[this.offset++]!);
      if (stop !== undefined) return stop;
    }
    return this.result();
  }
  /** One component; anything but undefined ends the walk with that answer. */
  private step(part: string): DescriptorPath | number | undefined {
    if (!part) return undefined;
    const error = searchEntry(this.fs, this.current);
    if (error) return error;
    const etcEntry = part === "." || servedSyntheticFile(part, this.hasMachineId) !== undefined;
    if (this.current.syntheticEtc && !etcEntry) return 44;
    this.dot = part === "." || part === "..";
    if (part === ".") return undefined;
    if (part === "..") return this.up();
    const next = lookupEntry(this.table, this.fs, this.current, part, this.hasMachineId);
    if (typeof next === "number") return next;
    if (next.kind === "missing") return this.missing(next);
    if (next.kind === NodeKinds.SYMLINK && next.handle !== undefined) {
      const procSelf = this.stepProcSelf(next);
      if (procSelf !== undefined) return procSelf === 0 ? undefined : procSelf;
      return this.expand(next.handle);
    }
    this.parents.push(this.current);
    this.current = next;
    return undefined;
  }
  /**
   * When `/proc` is backed by procfs, `/proc/self` is a symlink to `<pid>`. Keep the logical
   * `/proc/self` prefix across that non-final hop so `/proc/self/fd/N` reaches the caller's
   * descriptor table instead of looking up `/proc/<pid>/fd/N` in procfs.
   */
  private stepProcSelf(next: PathEntry): number | undefined {
    if (next.prefix !== "/proc/self" || next.handle === undefined || this.final()) return undefined;
    if (this.current.handle === undefined || !this.fs.stat(next.handle).procSelf) return undefined;
    if (this.expansions >= 40) return 32;
    const target = this.fs.readlink(next.handle);
    if (!/^\d+$/.test(target)) return undefined;
    const pidDir = resolvePath(this.fs, this.current.handle, target, false);
    if (typeof pidDir === "number" || pidDir.node === undefined) return undefined;
    if (this.fs.stat(pidDir.node).kind !== NodeKinds.DIRECTORY) return undefined;
    this.expansions++;
    this.parents.push(this.current);
    this.current = {
      prefix: "/proc/self",
      handle: pidDir.node,
      kind: NodeKinds.DIRECTORY,
      resolved: pidDir,
    };
    return 0;
  }
  private final(): boolean {
    return !this.pending.slice(this.offset).some(Boolean);
  }
  /** Whether the path as expanded so far ends in a slash and so must name a directory. */
  private trailing(): boolean {
    return this.pending[this.pending.length - 1] === "";
  }
  private missing(entry: PathEntry): DescriptorPath | number {
    if (!this.final() || !entry.resolved) return 44;
    return { resolved: { ...entry.resolved, trailingSlash: this.trailing() } };
  }
  private expand(link: number): number | undefined {
    const rest = this.pending.slice(this.offset);
    const target = followedTarget(
      this.fs,
      link,
      rest,
      this.finalLink,
      ++this.expansions,
      this.rooted,
    );
    if (typeof target === "number") return target;
    if (target.startsWith("/")) this.restart(this.root);
    this.pending = target.split("/").concat(rest);
    this.offset = 0;
    return undefined;
  }
  private restart(entry: PathEntry): undefined {
    this.current = entry;
    this.parents.length = 0;
    return undefined;
  }
  /** `..`: the walked parent, or in a rooted lookup the physical parent of a directory reached
   * through a descriptor or held as the start, and the root's own parent is the root. */
  private up(): number | undefined {
    const current = this.current;
    if (current.prefix === "") {
      if (!this.rooted) return 63;
      return this.restart(this.root);
    }
    const physical = this.rooted && (current.source !== undefined || !this.parents.length);
    if (physical) return this.physicalParent(current);
    const parent = this.parents.pop();
    if (!parent) return 63;
    this.current = parent;
    return undefined;
  }
  private physicalParent(entry: PathEntry): number | undefined {
    if (entry.handle === undefined) return 44;
    const parent = resolvePath(this.fs, entry.handle, "..", false, true);
    if (typeof parent === "number") return parent;
    if (parent.node === undefined) return 44;
    const atRoot = sameInode(this.fs, parent.node, this.root.handle);
    const directory: PathEntry = {
      prefix: undefined,
      kind: NodeKinds.DIRECTORY,
      handle: parent.node,
    };
    return this.restart(atRoot ? this.root : directory);
  }
  private result(): DescriptorPath | number | undefined {
    const current = this.current;
    const trailing = this.trailing();
    if (trailing && current.kind !== NodeKinds.DIRECTORY) return 54;
    if (current.source !== undefined) return { source: current.source };
    if (current.kind === NodeKinds.DEVICE) return { device: SyntheticName.NULL };
    if (current.kind === "virtual-file" && current.file) return { syntheticFile: current.file };
    // A virtual directory with no physical one behind it: ordinary resolution answers.
    if (current.handle === undefined) return undefined;
    if (!this.dot && current.resolved)
      return { resolved: { ...current.resolved, trailingSlash: trailing } };
    const here = resolvePath(this.fs, current.handle, ".");
    return typeof here === "number" ? here : { resolved: { ...here, trailingSlash: trailing } };
  }
}

/** The directory every `/` in a rooted lookup means: the root preopen, or the filesystem root
 * when the guest has closed it. */
function rootHandle(table: DescriptorTable, fs: FileSystem, directory: Descriptor): number {
  if (directory.preopen === "/" && directory.resource.kind === NodeKinds.DIRECTORY)
    return directory.resource.handle;
  const root = table.rootPreopen()?.resource;
  return root?.kind === NodeKinds.DIRECTORY ? root.handle : fs.preopen("/");
}

function isRootHandle(fs: FileSystem, handle: number): boolean {
  if (fs.isRootDirectory) return fs.isRootDirectory(handle);
  return sameInode(fs, handle, fs.preopen("/"));
}

/** Ordinary paths return their one resolved result; virtual aliases use the component walker.
 * Without `rooted` only the root directory sees aliases. A `rooted` lookup is in the guest's
 * root namespace (see FileSystem.resolve) from any directory: an absolute target restarts at
 * the root, `..` climbs to it, and a path that reaches a virtual name through a link or `..`
 * opens it as the spelled-out path would. */
export function resolveDescriptorPath(
  table: DescriptorTable,
  fs: FileSystem,
  directory: Descriptor,
  path: string,
  finalLink: FinalLinkPolicy,
  rooted = false,
  hasMachineId = fs.machineId !== undefined,
  startHandle?: number,
): DescriptorPath | number | undefined {
  if (directory.resource.kind !== NodeKinds.DIRECTORY) return undefined;
  const handle = startHandle ?? directory.resource.handle;
  if (!rooted && directory.preopen !== "/" && !isRootHandle(fs, handle)) {
    if (!mentionsSyntheticFile(path)) return undefined;
    const resolved = resolvePath(fs, handle, path, finalLink === "follow", false);
    if (typeof resolved === "number") return undefined;
    return syntheticFileMatch(fs, fs.preopen("/"), resolved, hasMachineId);
  }
  let rootCache: number | undefined;
  const root = () => (rootCache ??= rooted ? rootHandle(table, fs, directory) : handle);
  const ordinary = resolveOrdinaryPath(fs, handle, root, path, finalLink, rooted, hasMachineId);
  if (ordinary !== undefined || !path) return ordinary;
  const rootEntry = { prefix: "", kind: NodeKinds.DIRECTORY, handle: root() } as const;
  if (!sameInode(fs, handle, rootEntry.handle)) {
    // Preview1 paths are relative to their directory; only the root binding spells `/dev/...`.
    if (path.startsWith("/")) return 63;
    const start: PathEntry = { prefix: undefined, kind: NodeKinds.DIRECTORY, handle };
    return new AliasWalk(table, fs, rootEntry, start, path, finalLink, rooted, hasMachineId).run();
  }
  return new AliasWalk(
    table,
    fs,
    rootEntry,
    rootEntry,
    path,
    finalLink,
    rooted,
    hasMachineId,
  ).run();
}
