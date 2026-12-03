import { sameInode } from "../../core/fd-reopen.js";
import {
  retainCooperativePath,
  type CooperativePath,
  type CooperativePathLease,
  type CooperativeResolveOptions,
  type FileHandle,
  type FileStat,
  type FileSystem,
  type ResolvedPath,
} from "../../core/filesystem.js";
import { canonical } from "./adapter-helpers.js";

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
  readonly handle?: FileHandle;
  readonly resolved?: ResolvedPath;
  readonly syntheticEtc?: true;
}

interface ReservedParents {
  dev?: FileHandle;
  devFd?: FileHandle;
  procFd?: FileHandle;
  etc?: FileHandle;
}

function stdioAlias(name: string): number | undefined {
  if (name === "stdin") return 0;
  if (name === "stdout") return 1;
  if (name === "stderr") return 2;
  return undefined;
}

/** Direct logical alias spelling without `..`, trailing slash, or symlink hops. */
function directLogicalAlias(path: string): number | undefined {
  const parts = path.split("/");
  const last = parts[parts.length - 1];
  if (!last || last === "." || last === ".." || parts.includes("..")) return undefined;
  const normalized = parts.filter((part) => part && part !== ".").join("/");
  if (normalized === `dev/${last}`) return stdioAlias(last);
  if (normalized === `dev/fd/${last}` || normalized === `proc/self/fd/${last}`) {
    return /^\d+$/.test(last) ? Number(last) : undefined;
  }
  return undefined;
}

function resolveDirHandle(
  fs: FileSystem,
  root: FileHandle,
  relPath: string,
): FileHandle | undefined {
  const found = fs.resolve(root, relPath, true, true);
  if (typeof found === "number" || found.node === undefined) return undefined;
  return fs.stat(found.node).kind === "directory" ? found.node : undefined;
}

function matchesHandle(
  fs: FileSystem,
  handle: FileHandle | undefined,
  reserved: FileHandle | undefined,
): boolean {
  return handle !== undefined && reserved !== undefined && sameInode(fs, handle, reserved);
}

function isShadowedPath(
  fs: FileSystem,
  root: FileHandle,
  resolved: ResolvedPath,
  machineId: boolean,
): boolean {
  if (resolved.parent === undefined) return false;
  const name = resolved.name;
  if (name === "null" || stdioAlias(name) !== undefined) {
    return matchesHandle(fs, resolved.parent, resolveDirHandle(fs, root, "dev"));
  }
  if (/^\d+$/.test(name)) {
    return (
      matchesHandle(fs, resolved.parent, resolveDirHandle(fs, root, "dev/fd")) ||
      matchesHandle(fs, resolved.parent, resolveDirHandle(fs, root, "proc/self/fd"))
    );
  }
  if (machineId && name === "machine-id" && resolved.node === undefined) {
    return matchesHandle(fs, resolved.parent, resolveDirHandle(fs, root, "etc"));
  }
  return false;
}

function checkDirectorySearch(fs: FileSystem, entry: WalkEntry): number {
  if (entry.kind !== "directory") return 54;
  if (entry.handle === undefined) return 0;
  const result = fs.resolve(entry.handle, ".");
  return typeof result === "number" ? result : 0;
}

function isVirtualDirectory(prefix: string | undefined, machineId: boolean): boolean {
  if (prefix === undefined) return false;
  if (VIRTUAL_DIRECTORIES.includes(prefix)) return true;
  return machineId && prefix === "/etc";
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
  private dot = false;
  private readonly direct: number | undefined;

  constructor(
    private readonly fs: FileSystem,
    private readonly root: WalkEntry & { readonly handle: FileHandle },
    path: string,
    private readonly followFinal: boolean,
    private readonly options: CooperativeResolveOptions,
  ) {
    this.current = root;
    this.pending = path.split("/");
    this.direct = directLogicalAlias(path);
  }

  run(): CooperativePath | number {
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
    this.reserved.dev = resolveDirHandle(this.fs, this.root.handle, "dev");
    this.reserved.devFd = resolveDirHandle(this.fs, this.root.handle, "dev/fd");
    this.reserved.procFd = resolveDirHandle(this.fs, this.root.handle, "proc/self/fd");
    if (this.options.machineId) {
      this.reserved.etc = resolveDirHandle(this.fs, this.root.handle, "etc");
    }
    return this.reserved;
  }

  private step(part: string): CooperativePath | number | undefined {
    if (!part) return undefined;
    const searchErr = checkDirectorySearch(this.fs, this.current);
    if (searchErr) return searchErr;
    if (this.current.syntheticEtc && part !== "." && part !== "machine-id") return 44;
    this.dot = part === "." || part === "..";
    if (part === ".") return undefined;
    if (part === "..") return this.up();
    const special = this.matchReserved(part);
    if (special !== undefined) return special;
    return this.stepPhysical(part);
  }

  private matchReserved(part: string): CooperativePath | number | undefined {
    const dev = this.isDevParent();
    if (dev && part === "null") return this.finishNonAlias({ kind: "null" });
    if (dev) {
      const stdio = stdioAlias(part);
      if (stdio !== undefined) return this.finishAlias(stdio);
    }
    if (this.isFdParent() && /^\d+$/.test(part)) {
      return this.finishAlias(Number(part));
    }
    return undefined;
  }

  private isDevParent(): boolean {
    if (this.current.prefix === "/dev") return true;
    return matchesHandle(this.fs, this.current.handle, this.loadReserved().dev);
  }

  private isFdParent(): boolean {
    if (this.current.prefix === "/dev/fd" || this.current.prefix === "/proc/self/fd") return true;
    const reserved = this.loadReserved();
    return (
      matchesHandle(this.fs, this.current.handle, reserved.devFd) ||
      matchesHandle(this.fs, this.current.handle, reserved.procFd)
    );
  }

  private isEtcParent(): boolean {
    if (this.current.prefix === "/etc") return true;
    return matchesHandle(this.fs, this.current.handle, this.loadReserved().etc);
  }

  private finishAlias(logical: number): CooperativePath | number {
    if (!this.final() || this.trailing()) return 54;
    if (logical > MAX_LOGICAL_FD) return 44;
    if (this.expandedLink || logical !== this.direct || logical !== this.options.expectedAlias) {
      return 76;
    }
    return { kind: "alias", logical };
  }

  private finishNonAlias(
    endpoint: Extract<CooperativePath, { readonly kind: "null" | "machine-id" }>,
  ): CooperativePath | number {
    if (!this.final() || this.trailing()) return 54;
    if (this.options.expectedAlias !== null) return 76;
    return endpoint;
  }

  private stepPhysical(part: string): CooperativePath | number | undefined {
    const nextPrefix =
      this.current.prefix === undefined ? undefined : `${this.current.prefix}/${part}`;
    const resolved =
      this.current.handle === undefined
        ? undefined
        : this.fs.resolve(this.current.handle, part, false, false);
    if (typeof resolved === "number") return resolved;
    if (resolved?.node !== undefined) return this.stepNode(nextPrefix, resolved);
    return this.stepMissing(nextPrefix, part, resolved);
  }

  private stepNode(
    prefix: string | undefined,
    resolved: ResolvedPath,
  ): CooperativePath | number | undefined {
    const node = resolved.node!;
    const kind = this.fs.stat(node).kind;
    if (kind === "symlink") return this.stepSymlink(prefix, node, resolved);
    this.parents.push(this.current);
    this.current = { prefix, handle: node, kind, resolved };
    return undefined;
  }

  private stepSymlink(
    prefix: string | undefined,
    link: FileHandle,
    resolved: ResolvedPath,
  ): CooperativePath | number | undefined {
    if (prefix === "/proc/self" && !this.final() && this.current.handle !== undefined) {
      const procSelf = this.stepProcSelf(link);
      if (procSelf !== undefined) return procSelf === 0 ? undefined : procSelf;
    }
    const isFinal = this.final();
    if (isFinal && !this.followFinal) {
      if (this.trailing()) return 54;
      if (this.options.expectedAlias !== null) return 76;
      return { kind: "inode", ...resolved, trailingSlash: false };
    }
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
    if (this.expansions >= MAX_SYMLINK_EXPANSIONS) return 32;
    const target = this.fs.readlink(link);
    if (!/^\d+$/.test(target)) return undefined;
    const pidDir = this.fs.resolve(this.current.handle!, target, false, false);
    if (typeof pidDir === "number" || pidDir.node === undefined) return undefined;
    if (this.fs.stat(pidDir.node).kind !== "directory") return undefined;
    this.expansions++;
    this.parents.push(this.current);
    this.current = {
      prefix: "/proc/self",
      handle: pidDir.node,
      kind: "directory",
      resolved: pidDir,
    };
    return 0;
  }

  private stepMissing(
    prefix: string | undefined,
    part: string,
    resolved: ResolvedPath | undefined,
  ): CooperativePath | number | undefined {
    if (this.options.machineId && part === "machine-id" && this.isEtcParent()) {
      return this.finishNonAlias({ kind: "machine-id" });
    }
    if (!this.final() && isVirtualDirectory(prefix, this.options.machineId)) {
      this.parents.push(this.current);
      this.current = {
        prefix,
        kind: "directory",
        ...(prefix === "/etc" ? { syntheticEtc: true as const } : {}),
      };
      return undefined;
    }
    if (!this.final() || !resolved) return 44;
    if (this.options.expectedAlias !== null) return 76;
    return { kind: "inode", ...resolved, trailingSlash: this.trailing() };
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
    if (this.current.handle === undefined) return 44;
    const physical = this.fs.resolve(this.current.handle, "..", false, true);
    if (typeof physical === "number") return physical;
    if (physical.node === undefined) return 44;
    const atRoot = sameInode(this.fs, physical.node, this.root.handle);
    this.restart(
      atRoot ? this.root : { prefix: undefined, kind: "directory", handle: physical.node },
    );
    return undefined;
  }

  private finish(): CooperativePath | number {
    const trailing = this.trailing();
    if (trailing && this.current.kind !== "directory") return 54;
    if (this.options.expectedAlias !== null) return 76;
    if (this.current.handle === undefined) return 44;
    if (!this.dot && this.current.resolved) {
      return { kind: "inode", ...this.current.resolved, trailingSlash: trailing };
    }
    const here = this.fs.resolve(this.current.handle, ".");
    if (typeof here === "number") return here;
    return { kind: "inode", ...here, trailingSlash: trailing };
  }
}

/**
 * Guarded lookup for `runtime_fs.path_open_cooperative` (see `docs/host-abi.md`).
 * Uses a single-call fast path for ordinary paths and falls back to a component-by-component
 * walk for descriptor aliases, `/dev/null`, virtual `/etc/machine-id`, and symlink targets.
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
  if (
    options.expectedAlias === null &&
    !path.includes("dev") &&
    !path.includes("proc") &&
    !path.includes("machine-id")
  ) {
    const fast = fs.resolve(rootHandle, path, followFinal, true);
    if (typeof fast === "number" && fast !== 44) return fast;
    if (typeof fast !== "number" && !isShadowedPath(fs, rootHandle, fast, options.machineId)) {
      return retainCooperativePath(fs, { kind: "inode", ...fast });
    }
  }
  const rootEntry: WalkEntry & { readonly handle: FileHandle } = {
    prefix: "",
    kind: "directory",
    handle: rootHandle,
  };
  const walked = new CooperativeWalk(fs, rootEntry, path, followFinal, options).run();
  return typeof walked === "number" ? walked : retainCooperativePath(fs, walked);
}
