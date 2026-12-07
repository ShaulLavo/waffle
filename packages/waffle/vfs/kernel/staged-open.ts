import { FDFLAG_APPEND, FDFLAG_NONBLOCK, FDFLAG_SYNC } from "../../core/fd-flags.js";
import { decodePathBytes, encodePathBytes } from "../../core/path-bytes.js";
import type { VfsEngine } from "../engine.js";
import {
  stepMountDotDot,
  traverseMountedChildren,
  type MountNode,
  type RetainedDirRef,
  type WasiEngineHost,
} from "../engine-helpers.js";
import { reopenOpenFile } from "../engine-wasi-ops.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { ACCESS_EXEC, checkInodeAccess } from "../permissions.js";
import {
  SYMLOOP_MAX,
  type CallerContext,
  type InodeId,
  type InodeRecord,
  type OpenOptions,
} from "../types.js";
import { CanonicalOfd, type LastRefDrop, type ProcessFdTable } from "./ofd.js";
import type { PinWordRegistry } from "./slot-table.js";

/** Bit flags describing a staged guest descriptor entry during `STAGE_CONTEXT`. */
export const StageGuestFdFlag = {
  IS_VFS: 1 << 0,
  CAN_READ: 1 << 1,
  CAN_WRITE: 1 << 2,
  IS_MACHINE_ID: 1 << 3,
  IS_UNTRANSFERABLE: 1 << 4,
} as const;

/** Snapshot of one guest descriptor tracked during `STAGE_CONTEXT` for `/dev/fd/N` resolution. */
export interface StageGuestFdSpec {
  readonly guestFd: number;
  readonly flags: number;
  /** Kernel fd when `IS_VFS` is set; original resource index otherwise. */
  readonly ref: number;
}

/** Temporary virtual OFD metadata stored per staged `CanonicalOfd.id` until reply collection. */
export type StagedVirtualOfdMeta =
  | { readonly kind: "null-device"; readonly fdflags: number }
  | { readonly kind: "machine-id"; readonly fdflags: number }
  | {
      readonly kind: "reopen-non-vfs";
      readonly sourceIndex: number;
      readonly fdflags: number;
      readonly canRead: boolean;
      readonly canWrite: boolean;
    };

export interface StagedOpenContext {
  readonly engine: VfsEngine;
  readonly caller: CallerContext;
  readonly cwd: RetainedDirRef | undefined;
  readonly fds: ProcessFdTable;
  readonly guestFds: ReadonlyMap<number, StageGuestFdSpec>;
  readonly virtualOfds: Map<bigint, StagedVirtualOfdMeta>;
  readonly hasMachineId: boolean;
  readonly pinRegistry: PinWordRegistry | undefined;
  readonly onLastRef: ((drop: LastRefDrop) => void) | undefined;
}

export interface StagedOpenAction {
  readonly path: string;
  readonly options: OpenOptions;
  readonly nonBlock: boolean;
  readonly rights: bigint;
}

interface DirId {
  readonly mount: MountNode;
  readonly ino: InodeId;
}

interface ReservedDirs {
  dev?: DirId;
  devFd?: DirId;
  procFd?: DirId;
  etc?: DirId;
}

interface WalkNode {
  readonly prefix: string | undefined;
  readonly kind: InodeRecord["kind"] | "synthetic-dir";
  readonly mount?: MountNode;
  readonly ino?: InodeId;
  readonly record?: InodeRecord;
  readonly fromAlias?: true;
  readonly syntheticEtc?: true;
}

type WalkOutcome =
  | { readonly kind: "null-device"; readonly trailingSlash: boolean }
  | { readonly kind: "machine-id"; readonly trailingSlash: boolean }
  | { readonly kind: "fd-alias"; readonly guestFd: number; readonly trailingSlash: boolean }
  | {
      readonly kind: "physical";
      readonly dir: RetainedDirRef | undefined;
      readonly path: string;
    };

type FinalLinkMode = "follow" | "nofollow" | "exclusive-create";

const VIRTUAL_DIRS: ReadonlySet<string> = new Set([
  "/dev",
  "/dev/fd",
  "/proc",
  "/proc/self",
  "/proc/self/fd",
]);

function stagedOpenFdflags(options: OpenOptions, nonBlock: boolean): number {
  let flags = 0;
  if (options.append) flags |= FDFLAG_APPEND;
  if (nonBlock) flags |= FDFLAG_NONBLOCK;
  if (options.sync) flags |= FDFLAG_SYNC;
  return flags;
}

function stdioFd(part: string): number | undefined {
  if (part === "stdin") return 0;
  if (part === "stdout") return 1;
  if (part === "stderr") return 2;
  return undefined;
}

function sameDir(
  a: DirId | undefined,
  mount: MountNode | undefined,
  ino: InodeId | undefined,
): boolean {
  return (
    a !== undefined &&
    mount !== undefined &&
    ino !== undefined &&
    a.mount.id === mount.id &&
    a.ino === ino
  );
}

async function resolvePhysicalReserved(
  root: DirId,
  caller: CallerContext,
  parts: readonly string[],
): Promise<DirId | undefined> {
  let curMount = root.mount;
  let curIno = root.ino;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const found = await curMount.driver.lookup(caller, curIno, encodePathBytes(part));
    if (!found) return undefined;
    if (found.inode.kind === "symlink") {
      if (i !== 1 || parts[0] !== "proc" || part !== "self" || curMount.driver.kind !== "procfs") {
        return undefined;
      }
      const target = decodePathBytes(
        (await curMount.driver.readlink(caller, found.inode.ino)).target,
      );
      if (!/^\d+$/.test(target)) return undefined;
      const pidFound = await curMount.driver.lookup(caller, curIno, encodePathBytes(target));
      if (!pidFound || pidFound.inode.kind !== "directory") return undefined;
      curIno = pidFound.inode.ino;
      continue;
    }
    if (found.inode.kind !== "directory") return undefined;
    const crossed = await traverseMountedChildren(
      curMount,
      found.inode,
      found.entryVersion,
      caller,
      false,
    );
    curMount = crossed.mount;
    curIno = crossed.inode.ino;
  }
  return { mount: curMount, ino: curIno };
}

class StagedNamespaceWalker {
  private readonly host: WasiEngineHost;
  private readonly root: WalkNode;
  private readonly rootId: DirId;
  private readonly finalLink: FinalLinkMode;
  private readonly reserved: ReservedDirs = {};
  private reservedLoaded = false;
  private current: WalkNode;
  private readonly parents: WalkNode[] = [];
  private pending: string[];
  private offset = 0;
  private expansions = 0;
  private usedAliasDir = false;

  constructor(
    private readonly ctx: StagedOpenContext,
    rootMount: MountNode,
    rootRecord: InodeRecord,
    start: WalkNode,
    path: string,
    options: OpenOptions,
  ) {
    this.host = ctx.engine.wasiOpsHost();
    this.rootId = { mount: rootMount, ino: rootRecord.ino };
    this.root = {
      prefix: "",
      kind: "directory",
      mount: rootMount,
      ino: rootRecord.ino,
      record: rootRecord,
    };
    this.current = start;
    this.pending = path.split("/");
    if (options.create && options.exclusive) this.finalLink = "exclusive-create";
    else if (!options.noFollow) this.finalLink = "follow";
    else this.finalLink = "nofollow";
  }

  async run(originalPath: string): Promise<WalkOutcome> {
    while (this.offset < this.pending.length) {
      const part = this.pending[this.offset++]!;
      if (!part) continue;
      const outcome = await this.step(part);
      if (outcome !== undefined) return outcome;
    }
    return this.finish(originalPath);
  }

  private isFinal(): boolean {
    for (let i = this.offset; i < this.pending.length; i++) {
      if (this.pending[i]) return false;
    }
    return true;
  }

  private hasTrailingSlash(): boolean {
    return this.pending[this.pending.length - 1] === "";
  }

  private async loadReserved(): Promise<ReservedDirs> {
    if (this.reservedLoaded) return this.reserved;
    this.reservedLoaded = true;
    const { caller } = this.ctx;
    this.reserved.dev = await resolvePhysicalReserved(this.rootId, caller, ["dev"]);
    this.reserved.devFd = await resolvePhysicalReserved(this.rootId, caller, ["dev", "fd"]);
    this.reserved.procFd = await resolvePhysicalReserved(this.rootId, caller, [
      "proc",
      "self",
      "fd",
    ]);
    if (this.ctx.hasMachineId) {
      this.reserved.etc = await resolvePhysicalReserved(this.rootId, caller, ["etc"]);
    }
    return this.reserved;
  }

  private async isDevDir(): Promise<boolean> {
    if (this.current.fromAlias) return false;
    if (this.current.prefix === "/dev") return true;
    const reserved = await this.loadReserved();
    return sameDir(reserved.dev, this.current.mount, this.current.ino);
  }

  private async isFdDir(): Promise<boolean> {
    if (this.current.fromAlias) return false;
    if (this.current.prefix === "/dev/fd" || this.current.prefix === "/proc/self/fd") return true;
    const reserved = await this.loadReserved();
    return (
      sameDir(reserved.devFd, this.current.mount, this.current.ino) ||
      sameDir(reserved.procFd, this.current.mount, this.current.ino)
    );
  }

  private async isEtcDir(): Promise<boolean> {
    if (this.current.fromAlias) return false;
    if (this.current.prefix === "/etc") return true;
    const reserved = await this.loadReserved();
    return sameDir(reserved.etc, this.current.mount, this.current.ino);
  }

  private checkCurrentSearch(): void {
    if (this.current.kind !== "directory" && this.current.kind !== "synthetic-dir") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Component is not a directory");
    }
    if (this.current.record && this.current.mount) {
      checkInodeAccess(this.ctx.caller, this.current.record, ACCESS_EXEC, this.current.mount.flags);
    }
  }

  private async step(part: string): Promise<WalkOutcome | undefined> {
    this.checkCurrentSearch();
    if (this.current.syntheticEtc && part !== "." && part !== "machine-id") {
      throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    }
    if (part === ".") return undefined;
    if (part === "..") {
      await this.stepUp();
      return undefined;
    }
    const virtualResult = await this.tryVirtualEntry(part);
    if (virtualResult === "consumed") return undefined;
    if (virtualResult !== undefined) return virtualResult;
    return this.stepPhysical(part);
  }

  private async tryVirtualEntry(part: string): Promise<WalkOutcome | "consumed" | undefined> {
    if (await this.isDevDir()) {
      if (part === "null") {
        if (!this.isFinal()) throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
        return { kind: "null-device", trailingSlash: this.hasTrailingSlash() };
      }
      const stdio = stdioFd(part);
      if (stdio !== undefined) return this.enterFdAlias(stdio);
    }
    if ((await this.isFdDir()) && /^\d+$/.test(part)) {
      return this.enterFdAlias(Number(part));
    }
    return undefined;
  }

  private async enterFdAlias(guestFd: number): Promise<WalkOutcome | "consumed"> {
    const spec = this.ctx.guestFds.get(guestFd);
    if (!spec) throw new VfsErrnoError(Errno.ENOENT, `Descriptor ${guestFd} is not open`);
    if (this.isFinal()) {
      return { kind: "fd-alias", guestFd, trailingSlash: this.hasTrailingSlash() };
    }
    if ((spec.flags & StageGuestFdFlag.IS_VFS) === 0) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a directory`);
    }
    const kernelEntry = this.ctx.fds.get(spec.ref);
    if (!kernelEntry || kernelEntry.ofd.isClosed || kernelEntry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a directory`);
    }
    const file = kernelEntry.ofd.resource.file;
    const mount = this.host.getMount(file.mountId);
    if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Mount is no longer active");
    const record = await mount.driver.getattr(this.ctx.caller, file.inode);
    if (record.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a directory`);
    }
    this.usedAliasDir = true;
    this.parents.length = 0;
    this.current = {
      prefix: undefined,
      kind: "directory",
      mount,
      ino: record.ino,
      record,
      fromAlias: true,
    };
    return "consumed";
  }

  private async stepUp(): Promise<void> {
    if (this.current.prefix === "") {
      this.restart(this.root);
      return;
    }
    if (
      this.current.mount &&
      this.current.ino !== undefined &&
      (this.current.fromAlias || this.parents.length === 0)
    ) {
      const parent = await stepMountDotDot(
        this.current.mount,
        this.current.ino,
        this.rootId.mount,
        this.rootId.ino,
        false,
        false,
      );
      if (sameDir(this.rootId, parent.mount, parent.inode)) {
        this.restart(this.root);
        return;
      }
      const record = await parent.mount.driver.getattr(this.ctx.caller, parent.inode);
      this.restart({
        prefix: undefined,
        kind: record.kind,
        mount: parent.mount,
        ino: parent.inode,
        record,
      });
      return;
    }
    const parent = this.parents.pop();
    this.current = parent ?? this.root;
  }

  private restart(node: WalkNode): void {
    this.current = node;
    this.parents.length = 0;
  }

  private async stepPhysical(part: string): Promise<WalkOutcome | undefined> {
    const nextPrefix =
      this.current.prefix === undefined || this.current.fromAlias
        ? undefined
        : `${this.current.prefix}/${part}`;
    if (!this.current.mount || this.current.ino === undefined) {
      return this.stepMissing(nextPrefix, part);
    }
    const found = await this.current.mount.driver.lookup(
      this.ctx.caller,
      this.current.ino,
      encodePathBytes(part),
    );
    if (!found) return this.stepMissing(nextPrefix, part);
    if (found.inode.kind === "symlink") {
      return this.stepSymlink(nextPrefix, this.current.mount, found.inode);
    }
    const crossed = await traverseMountedChildren(
      this.current.mount,
      found.inode,
      found.entryVersion,
      this.ctx.caller,
      false,
    );
    if (this.isFinal() && this.usedAliasDir) {
      const leaf = this.hasTrailingSlash() ? `${part}/` : part;
      return {
        kind: "physical",
        dir: { mountId: this.current.mount.id, dirIno: this.current.ino },
        path: leaf,
      };
    }
    this.parents.push(this.current);
    this.current = {
      prefix: nextPrefix,
      kind: crossed.inode.kind,
      mount: crossed.mount,
      ino: crossed.inode.ino,
      record: crossed.inode,
    };
    return undefined;
  }

  private async stepSymlink(
    nextPrefix: string | undefined,
    mount: MountNode,
    inode: InodeRecord,
  ): Promise<WalkOutcome | undefined> {
    if (nextPrefix === "/proc/self" && mount.driver.kind === "procfs" && !this.isFinal()) {
      const stepped = await this.stepProcSelf(mount, inode.ino);
      if (stepped) return undefined;
    }
    const final = this.isFinal();
    if (final && this.finalLink !== "follow" && this.hasTrailingSlash()) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash on symlink");
    }
    if (final && this.finalLink === "exclusive-create") {
      throw new VfsErrnoError(Errno.EEXIST, "File already exists");
    }
    if (final && this.finalLink === "nofollow") {
      throw new VfsErrnoError(Errno.ELOOP, "Cannot follow symlink with O_NOFOLLOW");
    }
    if (++this.expansions > SYMLOOP_MAX) {
      throw new VfsErrnoError(Errno.ELOOP, "Too many levels of symbolic links");
    }
    const link = await mount.driver.readlink(this.ctx.caller, inode.ino);
    const target = decodePathBytes(link.target);
    if (!target) throw new VfsErrnoError(Errno.ENOENT, "Empty symlink target");
    const rest = this.pending.slice(this.offset);
    if (target.startsWith("/")) this.restart(this.root);
    this.pending = target.split("/").concat(rest);
    this.offset = 0;
    return undefined;
  }

  private async stepProcSelf(mount: MountNode, linkIno: InodeId): Promise<boolean> {
    if (this.expansions >= SYMLOOP_MAX || this.current.ino === undefined) return false;
    const link = await mount.driver.readlink(this.ctx.caller, linkIno);
    const target = decodePathBytes(link.target);
    if (!/^\d+$/.test(target)) return false;
    const pidFound = await mount.driver.lookup(
      this.ctx.caller,
      this.current.ino,
      encodePathBytes(target),
    );
    if (!pidFound || pidFound.inode.kind !== "directory") return false;
    this.expansions++;
    this.parents.push(this.current);
    this.current = {
      prefix: "/proc/self",
      kind: "directory",
      mount,
      ino: pidFound.inode.ino,
      record: pidFound.inode,
    };
    return true;
  }

  private async stepMissing(
    nextPrefix: string | undefined,
    part: string,
  ): Promise<WalkOutcome | undefined> {
    if (this.ctx.hasMachineId && part === "machine-id" && (await this.isEtcDir())) {
      if (!this.isFinal()) throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
      return { kind: "machine-id", trailingSlash: this.hasTrailingSlash() };
    }
    if (!this.isFinal() && this.isSyntheticDir(nextPrefix)) {
      this.parents.push(this.current);
      this.current = {
        prefix: nextPrefix,
        kind: "synthetic-dir",
        ...(nextPrefix === "/etc" ? { syntheticEtc: true as const } : {}),
      };
      return undefined;
    }
    if (this.isFinal() && this.current.mount && this.current.ino !== undefined) {
      const leaf = this.hasTrailingSlash() ? `${part}/` : part;
      return {
        kind: "physical",
        dir: { mountId: this.current.mount.id, dirIno: this.current.ino },
        path: leaf,
      };
    }
    throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
  }

  private isSyntheticDir(prefix: string | undefined): boolean {
    if (prefix === undefined) return false;
    if (VIRTUAL_DIRS.has(prefix)) return true;
    return this.ctx.hasMachineId && prefix === "/etc";
  }

  private finish(originalPath: string): WalkOutcome {
    const trailingSlash = this.hasTrailingSlash();
    if (
      trailingSlash &&
      this.current.kind !== "directory" &&
      this.current.kind !== "synthetic-dir"
    ) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
    }
    if (this.current.kind === "synthetic-dir") {
      throw new VfsErrnoError(Errno.ENOENT, "Virtual directory does not exist");
    }
    if (this.usedAliasDir && this.current.mount && this.current.ino !== undefined) {
      return {
        kind: "physical",
        dir: { mountId: this.current.mount.id, dirIno: this.current.ino },
        path: ".",
      };
    }
    return { kind: "physical", dir: this.ctx.cwd, path: originalPath };
  }
}

function makeVirtualOfd(
  ctx: StagedOpenContext,
  label: string,
  nonBlock: boolean,
  meta: StagedVirtualOfdMeta,
): CanonicalOfd {
  const ofd = new CanonicalOfd(
    { kind: "device", deviceKind: 0 },
    { label, nonBlock, pinRegistry: ctx.pinRegistry, onLastRef: ctx.onLastRef },
  );
  ctx.virtualOfds.set(ofd.id, meta);
  return ofd;
}

function openNullDevice(
  ctx: StagedOpenContext,
  action: StagedOpenAction,
  trailingSlash: boolean,
): CanonicalOfd {
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, "/dev/null is not a directory");
  }
  if (action.options.create && action.options.exclusive) {
    throw new VfsErrnoError(Errno.EEXIST, "/dev/null already exists");
  }
  return makeVirtualOfd(ctx, action.path, action.nonBlock, {
    kind: "null-device",
    fdflags: stagedOpenFdflags(action.options, action.nonBlock),
  });
}

function openMachineId(
  ctx: StagedOpenContext,
  action: StagedOpenAction,
  trailingSlash: boolean,
): CanonicalOfd {
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, "/etc/machine-id is not a directory");
  }
  if (action.options.create && action.options.exclusive) {
    throw new VfsErrnoError(Errno.EEXIST, "/etc/machine-id already exists");
  }
  const wantsWrite = action.options.access === "write" || action.options.access === "readwrite";
  if (action.options.truncate || wantsWrite) {
    throw new VfsErrnoError(Errno.EACCES, "/etc/machine-id is read-only");
  }
  return makeVirtualOfd(ctx, action.path, action.nonBlock, {
    kind: "machine-id",
    fdflags: stagedOpenFdflags(action.options, action.nonBlock),
  });
}

function assertNonVfsAccess(
  canRead: boolean,
  canWrite: boolean,
  access: OpenOptions["access"],
): void {
  if ((access === "read" || access === "readwrite") && !canRead) {
    throw new VfsErrnoError(Errno.EACCES, "Descriptor lacks read access");
  }
  if ((access === "write" || access === "readwrite") && !canWrite) {
    throw new VfsErrnoError(Errno.EACCES, "Descriptor lacks write access");
  }
}

function reopenVirtualAlias(
  ctx: StagedOpenContext,
  meta: StagedVirtualOfdMeta,
  action: StagedOpenAction,
  trailingSlash: boolean,
): { readonly ofd: CanonicalOfd; readonly rights: bigint; readonly retain: boolean } {
  if (meta.kind === "null-device") {
    return {
      ofd: openNullDevice(ctx, action, trailingSlash),
      rights: action.rights,
      retain: false,
    };
  }
  if (meta.kind === "machine-id") {
    return { ofd: openMachineId(ctx, action, trailingSlash), rights: action.rights, retain: false };
  }
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
  }
  assertNonVfsAccess(meta.canRead, meta.canWrite, action.options.access);
  const ofd = makeVirtualOfd(ctx, action.path, action.nonBlock, {
    kind: "reopen-non-vfs",
    sourceIndex: meta.sourceIndex,
    fdflags: stagedOpenFdflags(action.options, action.nonBlock),
    canRead: meta.canRead,
    canWrite: meta.canWrite,
  });
  return { ofd, rights: action.rights, retain: false };
}

async function reopenStagedFdAlias(
  ctx: StagedOpenContext,
  guestFd: number,
  action: StagedOpenAction,
  trailingSlash: boolean,
): Promise<{ readonly ofd: CanonicalOfd; readonly rights: bigint; readonly retain: boolean }> {
  if (action.options.create || action.options.exclusive) {
    throw new VfsErrnoError(Errno.EINVAL, "Cannot create or exclusive-open descriptor alias");
  }
  const spec = ctx.guestFds.get(guestFd);
  if (!spec) throw new VfsErrnoError(Errno.ENOENT, `Descriptor ${guestFd} is not open`);
  if ((spec.flags & StageGuestFdFlag.IS_VFS) === 0) {
    if (action.options.directory || trailingSlash) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a directory`);
    }
    if ((spec.flags & StageGuestFdFlag.IS_MACHINE_ID) !== 0) {
      return {
        ofd: openMachineId(ctx, action, trailingSlash),
        rights: action.rights,
        retain: false,
      };
    }
    const canRead = (spec.flags & StageGuestFdFlag.CAN_READ) !== 0;
    const canWrite = (spec.flags & StageGuestFdFlag.CAN_WRITE) !== 0;
    assertNonVfsAccess(canRead, canWrite, action.options.access);
    const ofd = makeVirtualOfd(ctx, action.path, action.nonBlock, {
      kind: "reopen-non-vfs",
      sourceIndex: spec.ref,
      fdflags: stagedOpenFdflags(action.options, action.nonBlock),
      canRead,
      canWrite,
    });
    return { ofd, rights: action.rights, retain: false };
  }
  const entry = ctx.fds.get(spec.ref);
  if (!entry || entry.ofd.isClosed) {
    throw new VfsErrnoError(Errno.ENOENT, `Descriptor ${guestFd} is not open`);
  }
  const virtualMeta = ctx.virtualOfds.get(entry.ofd.id);
  if (virtualMeta) return reopenVirtualAlias(ctx, virtualMeta, action, trailingSlash);
  if (entry.ofd.resource.kind !== "vfs") {
    throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a VFS file`);
  }
  const sourceFile = entry.ofd.resource.file;
  const stat = await sourceFile.stat();
  if (stat.kind === "directory") {
    if (action.options.truncate) throw new VfsErrnoError(Errno.EISDIR, "Cannot truncate directory");
    const wantsWrite = action.options.access === "write" || action.options.access === "readwrite";
    if (wantsWrite) throw new VfsErrnoError(Errno.EACCES, "Cannot open directory for write");
    return { ofd: entry.ofd, rights: entry.rights & action.rights, retain: true };
  }
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
  }
  const reopened = await reopenOpenFile(ctx.engine, sourceFile, action.options, ctx.caller);
  const ofd = new CanonicalOfd(
    { kind: "vfs", file: reopened },
    {
      label: action.path,
      nonBlock: action.nonBlock,
      pinRegistry: ctx.pinRegistry,
      onLastRef: ctx.onLastRef,
    },
  );
  return { ofd, rights: action.rights, retain: false };
}

/**
 * Resolve and open a staged `addopen` action through the ordinary guest open namespace
 * (`/dev/null`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/N`, `/proc/self/fd/N`,
 * and virtual `/etc/machine-id`) against the staged descriptor table and root namespace.
 */
export async function openInStagedNamespace(
  ctx: StagedOpenContext,
  action: StagedOpenAction,
): Promise<{ readonly ofd: CanonicalOfd; readonly rights: bigint; readonly retain: boolean }> {
  if (!action.path) throw new VfsErrnoError(Errno.ENOENT, "Empty path");
  const host = ctx.engine.wasiOpsHost();
  const rootPolicy = host.policyFor(ctx.caller, false, undefined, true);
  const rootMount = rootPolicy.rootMount;
  const rootRecord = await rootMount.driver.getattr(ctx.caller, rootPolicy.rootDir);
  let start: WalkNode;
  if (action.path.startsWith("/") || !ctx.cwd) {
    start = {
      prefix: "",
      kind: "directory",
      mount: rootMount,
      ino: rootRecord.ino,
      record: rootRecord,
    };
  } else {
    const cwdMount = host.getMount(ctx.cwd.mountId);
    if (!cwdMount) throw new VfsErrnoError(Errno.ENOENT, "Working directory mount released");
    const cwdRecord = await cwdMount.driver.getattr(ctx.caller, ctx.cwd.dirIno);
    const isRoot = cwdMount.id === rootMount.id && cwdRecord.ino === rootRecord.ino;
    start = {
      prefix: isRoot ? "" : undefined,
      kind: cwdRecord.kind,
      mount: cwdMount,
      ino: cwdRecord.ino,
      record: cwdRecord,
    };
  }
  const walker = new StagedNamespaceWalker(
    ctx,
    rootMount,
    rootRecord,
    start,
    action.path,
    action.options,
  );
  const outcome = await walker.run(action.path);
  if (outcome.kind === "null-device") {
    return {
      ofd: openNullDevice(ctx, action, outcome.trailingSlash),
      rights: action.rights,
      retain: false,
    };
  }
  if (outcome.kind === "machine-id") {
    return {
      ofd: openMachineId(ctx, action, outcome.trailingSlash),
      rights: action.rights,
      retain: false,
    };
  }
  if (outcome.kind === "fd-alias") {
    return reopenStagedFdAlias(ctx, outcome.guestFd, action, outcome.trailingSlash);
  }
  const file = await ctx.engine.openPath(
    encodePathBytes(outcome.path),
    action.options,
    ctx.caller,
    outcome.dir,
  );
  const ofd = new CanonicalOfd(
    { kind: "vfs", file },
    {
      label: action.path,
      nonBlock: action.nonBlock,
      pinRegistry: ctx.pinRegistry,
      onLastRef: ctx.onLastRef,
    },
  );
  return { ofd, rights: action.rights, retain: false };
}
