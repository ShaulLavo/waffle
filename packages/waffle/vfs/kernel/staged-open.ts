import { objectFreeze } from "../../proc/intrinsics/core.js";
import { FDFLAG_APPEND, FDFLAG_NONBLOCK, FDFLAG_SYNC } from "../../core/fd-flags.js";
import { decodePathBytes, encodePathBytes } from "../../core/path-bytes.js";
import {
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  resolveFileAliasModeRights,
  resolveNonFileAliasRights,
  type AliasRightsPair,
} from "../../core/rights.js";
import type { VfsEngine } from "../engine.js";
import {
  stepMountDotDot,
  traverseMountedChildren,
  type MountNode,
  type RetainedDirRef,
  type WasiEngineHost,
} from "../engine-helpers.js";
import { reopenOpenFile } from "../engine-wasi-ops.js";
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js";
import { ACCESS_EXEC, checkInodeAccess } from "../permissions.js";
import {
  SYMLOOP_MAX,
  type CallerContext,
  type InodeId,
  type InodeRecord,
  type OpenOptions,
  DriverKind,
} from "../types.js";
import { CanonicalOfd, type LastRefDrop, type ProcessFdTable, OfdResourceKind } from "./ofd.js";
import type { PinWordRegistry } from "./slot-table.js";
import { socketKernelRightsToWasiMask, socketWasiRightsToKernelMask } from "./socket-rights.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { OpenAccess } from "../../core/open-access.js";
import {
  descriptorNameErrno,
  refusesDirectoryOpen,
  slashedCreateErrno,
  unfollowedLinkErrno,
} from "../../core/control/open-rules.js";
import { SyntheticName, SyntheticKind, stdioFdForName } from "../../core/synthetic-names.js";
import {
  servedSyntheticFile,
  SyntheticDirectory,
  syntheticFileFromCode,
  type SyntheticFileName,
} from "../../core/synthetic-files.js";

/** Marks a walk step that consumed its path part itself, so no further outcome applies. */
const WalkStep = objectFreeze({ CONSUMED: "consumed" } as const);

/** Bit flags describing a staged guest descriptor entry during `STAGE_CONTEXT`. */
export const StageGuestFdFlag = objectFreeze({
  IS_VFS: 1 << 0,
  /** A synthetic `/etc` file; `ref` is its table code (core/synthetic-files.ts). */
  IS_SYNTHETIC_FILE: 1 << 1,
  IS_UNTRANSFERABLE: 1 << 2,
} as const);

/** Snapshot of one guest descriptor tracked during `STAGE_CONTEXT` for `/dev/fd/N` resolution. */
export interface StageGuestFdSpec {
  readonly guestFd: number;
  readonly flags: number;
  /**
   * Kernel fd when `IS_VFS` is set, the table code when `IS_SYNTHETIC_FILE` is set, and the
   * original resource index otherwise.
   */
  readonly ref: number;
  readonly rightsBase: bigint;
  readonly rightsInheriting: bigint;
}

/** Temporary virtual OFD metadata stored per staged `CanonicalOfd.id` until reply collection. */
export type StagedVirtualOfdMeta =
  | { readonly kind: "null-device"; readonly fdflags: number }
  | { readonly kind: "synthetic-file"; readonly file: SyntheticFileName; readonly fdflags: number }
  | { readonly kind: "reopen-non-vfs"; readonly sourceIndex: number; readonly fdflags: number };

export interface StagedOpenContext {
  readonly engine: VfsEngine;
  readonly caller: CallerContext;
  readonly cwd: RetainedDirRef | undefined;
  readonly fds: ProcessFdTable;
  readonly guestFds: ReadonlyMap<number, StageGuestFdSpec>;
  readonly virtualOfds: Map<bigint, StagedVirtualOfdMeta>;
  readonly hasMachineId: boolean;
  readonly pinRegistry: PinWordRegistry | undefined;
  readonly onLastFdClosed: ((drop: LastRefDrop) => void) | undefined;
  readonly onLastRef: ((drop: LastRefDrop) => void) | undefined;
}

export interface StagedOpenAction {
  readonly path: string;
  readonly options: OpenOptions;
  readonly nonBlock: boolean;
  readonly rights: bigint;
  readonly wasiRightsBase: bigint;
  readonly wasiRightsInheriting: bigint;
}

export interface StagedOpenResult {
  readonly ofd: CanonicalOfd;
  readonly rights: bigint;
  readonly retain: boolean;
  readonly wasiRightsBase: bigint;
  readonly wasiRightsInheriting: bigint;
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
  | {
      readonly kind: "synthetic-file";
      readonly file: SyntheticFileName;
      readonly trailingSlash: boolean;
    }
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
  host: WasiEngineHost,
  caller: CallerContext,
  path: string,
): Promise<DirId | undefined> {
  try {
    const resolved = await host.resolve(
      encodePathBytes(path),
      host.policyFor(caller, true, undefined, true),
    );
    if (resolved.kind !== "existing" || resolved.inode.kind !== NodeKinds.DIRECTORY)
      return undefined;
    return { mount: resolved.mount, ino: resolved.inode.ino };
  } catch (err) {
    if (isVfsErrnoError(err)) return undefined;
    throw err;
  }
}

class StagedNamespaceWalker {
  private readonly host: WasiEngineHost;
  private readonly root: WalkNode;
  private readonly rootId: DirId;
  private readonly finalLink: FinalLinkMode;
  private readonly directory: boolean;
  private readonly create: boolean;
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
      kind: NodeKinds.DIRECTORY,
      mount: rootMount,
      ino: rootRecord.ino,
      record: rootRecord,
    };
    this.current = start;
    this.pending = path.split("/");
    if (options.create && options.exclusive) this.finalLink = "exclusive-create";
    else if (!options.noFollow) this.finalLink = "follow";
    else this.finalLink = "nofollow";
    this.directory = options.directory === true;
    this.create = options.create === true;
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
    this.reserved.dev = await resolvePhysicalReserved(this.host, caller, "/dev");
    this.reserved.devFd = await resolvePhysicalReserved(this.host, caller, "/dev/fd");
    this.reserved.procFd = await resolvePhysicalReserved(this.host, caller, "/proc/self/fd");
    this.reserved.etc = await resolvePhysicalReserved(this.host, caller, SyntheticDirectory.PATH);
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
    if (this.current.prefix === SyntheticDirectory.PATH) return true;
    const reserved = await this.loadReserved();
    return sameDir(reserved.etc, this.current.mount, this.current.ino);
  }

  private checkCurrentSearch(): void {
    if (this.current.kind !== NodeKinds.DIRECTORY && this.current.kind !== "synthetic-dir") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Component is not a directory");
    }
    if (this.current.record && this.current.mount) {
      checkInodeAccess(this.ctx.caller, this.current.record, ACCESS_EXEC, this.current.mount.flags);
    }
  }

  private async step(part: string): Promise<WalkOutcome | undefined> {
    this.checkCurrentSearch();
    if (this.create && this.isFinal() && this.hasTrailingSlash()) this.refuseSlashedCreate(part);
    const etcEntry = part === "." || servedSyntheticFile(part, this.ctx.hasMachineId) !== undefined;
    if (this.current.syntheticEtc && !etcEntry) {
      throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    }
    if (part === ".") return undefined;
    if (part === "..") {
      await this.stepUp();
      return undefined;
    }
    const virtualResult = await this.tryVirtualEntry(part);
    if (virtualResult === WalkStep.CONSUMED) return undefined;
    if (virtualResult !== undefined) return virtualResult;
    return this.stepPhysical(part);
  }

  private async tryVirtualEntry(
    part: string,
  ): Promise<WalkOutcome | typeof WalkStep.CONSUMED | undefined> {
    if (await this.isDevDir()) {
      if (part === SyntheticName.NULL) {
        if (!this.isFinal()) throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
        return { kind: SyntheticKind.NULL_DEVICE, trailingSlash: this.hasTrailingSlash() };
      }
      const stdio = stdioFdForName(part);
      if (stdio !== undefined) return this.enterFdAlias(stdio);
    }
    if ((await this.isFdDir()) && /^\d+$/.test(part)) {
      return this.enterFdAlias(Number(part));
    }
    return undefined;
  }

  /** Refuses a final link this open does not follow, as Linux does. */
  private refuseUnfollowedLink(): never {
    const errno = unfollowedLinkErrno(this.directory, Errno);
    throw new VfsErrnoError(errno, "Final symbolic link not followed");
  }

  /** O_CREAT of a name ending in '/' creates and follows nothing; see {@link slashedCreateErrno}. */
  private refuseSlashedCreate(part: string): never {
    const dots = part === "." || part === "..";
    const errno = slashedCreateErrno(dots, this.finalLink === "exclusive-create", Errno);
    throw new VfsErrnoError(errno, "O_CREAT of a name ending in '/'");
  }

  private async enterFdAlias(guestFd: number): Promise<WalkOutcome | typeof WalkStep.CONSUMED> {
    const spec = this.ctx.guestFds.get(guestFd);
    if (!spec) throw new VfsErrnoError(Errno.ENOENT, `Descriptor ${guestFd} is not open`);
    if (this.isFinal()) {
      const exclusive = this.finalLink === "exclusive-create";
      // A trailing slash follows the name even under O_NOFOLLOW.
      const follow = this.finalLink === "follow" || this.hasTrailingSlash();
      const intent = { create: this.create, exclusive, directory: this.directory };
      const errno = descriptorNameErrno(intent, follow, Errno);
      if (errno !== undefined) throw new VfsErrnoError(errno, "Descriptor name is a link");
      return { kind: "fd-alias", guestFd, trailingSlash: this.hasTrailingSlash() };
    }
    if ((spec.flags & StageGuestFdFlag.IS_VFS) === 0) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a directory`);
    }
    const kernelEntry = this.ctx.fds.get(spec.ref);
    if (
      !kernelEntry ||
      kernelEntry.ofd.isClosed ||
      kernelEntry.ofd.resource.kind !== OfdResourceKind.VFS
    ) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a directory`);
    }
    const file = kernelEntry.ofd.resource.file;
    const mount = this.host.getMount(file.mountId);
    if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Mount is no longer active");
    const record = await mount.driver.getattr(this.ctx.caller, file.inode);
    if (record.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a directory`);
    }
    this.usedAliasDir = true;
    this.parents.length = 0;
    this.current = {
      prefix: undefined,
      kind: NodeKinds.DIRECTORY,
      mount,
      ino: record.ino,
      record,
      fromAlias: true,
    };
    return WalkStep.CONSUMED;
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
    if (nextPrefix === "/proc/self" && mount.driver.kind === DriverKind.PROCFS && !this.isFinal()) {
      const stepped = await this.stepProcSelf(mount, inode.ino);
      if (stepped) return undefined;
    }
    const final = this.isFinal();
    // An exclusive create named with a trailing slash was refused in step(), before the lookup.
    if (final && this.finalLink === "exclusive-create") {
      throw new VfsErrnoError(Errno.EEXIST, "File already exists");
    }
    // A trailing slash follows a final link even under O_NOFOLLOW.
    if (final && this.finalLink === "nofollow" && !this.hasTrailingSlash()) {
      this.refuseUnfollowedLink();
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
    if (!pidFound || pidFound.inode.kind !== NodeKinds.DIRECTORY) return false;
    this.expansions++;
    this.parents.push(this.current);
    this.current = {
      prefix: "/proc/self",
      kind: NodeKinds.DIRECTORY,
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
    const file = servedSyntheticFile(part, this.ctx.hasMachineId);
    if (file !== undefined && (await this.isEtcDir())) {
      if (!this.isFinal()) throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
      return { kind: SyntheticKind.SYNTHETIC_FILE, file, trailingSlash: this.hasTrailingSlash() };
    }
    if (!this.isFinal() && this.isSyntheticDir(nextPrefix)) {
      this.parents.push(this.current);
      this.current = {
        prefix: nextPrefix,
        kind: "synthetic-dir",
        ...(nextPrefix === SyntheticDirectory.PATH ? { syntheticEtc: true as const } : {}),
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
    return VIRTUAL_DIRS.has(prefix) || prefix === SyntheticDirectory.PATH;
  }

  private finish(originalPath: string): WalkOutcome {
    const trailingSlash = this.hasTrailingSlash();
    if (
      trailingSlash &&
      this.current.kind !== NodeKinds.DIRECTORY &&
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
    { kind: OfdResourceKind.DEVICE, deviceKind: 0, unit: 0 },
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
    kind: SyntheticKind.NULL_DEVICE,
    fdflags: stagedOpenFdflags(action.options, action.nonBlock),
  });
}

/** A synthetic `/etc` file is a read-only regular file. */
function openSyntheticFile(
  ctx: StagedOpenContext,
  action: StagedOpenAction,
  file: SyntheticFileName,
  trailingSlash: boolean,
): CanonicalOfd {
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, `${action.path} is not a directory`);
  }
  if (action.options.create && action.options.exclusive) {
    throw new VfsErrnoError(Errno.EEXIST, `${action.path} already exists`);
  }
  const wantsWrite =
    action.options.access === OpenAccess.WRITE || action.options.access === OpenAccess.READWRITE;
  if (action.options.truncate || wantsWrite) {
    throw new VfsErrnoError(Errno.EACCES, `${action.path} is read-only`);
  }
  return makeVirtualOfd(ctx, action.path, action.nonBlock, {
    kind: SyntheticKind.SYNTHETIC_FILE,
    file,
    fdflags: stagedOpenFdflags(action.options, action.nonBlock),
  });
}

function intersectNonFileOrThrow(
  spec: StageGuestFdSpec,
  action: StagedOpenAction,
  accessMask: bigint,
): AliasRightsPair {
  const rights = resolveNonFileAliasRights(
    spec.rightsBase,
    spec.rightsInheriting,
    action.wasiRightsBase,
    action.wasiRightsInheriting,
    true,
    accessMask,
  );
  if (typeof rights === "number") {
    throw new VfsErrnoError(Errno.EACCES, "Descriptor alias lacks requested access");
  }
  return rights;
}

/** `/dev/fd/N` of a synthetic file opens it again read-only, as a path open would. */
function rejectSyntheticWrite(action: StagedOpenAction): void {
  const wantsWrite = (action.wasiRightsBase & RIGHT_FD_WRITE) !== 0n;
  if (action.options.truncate || wantsWrite) {
    throw new VfsErrnoError(Errno.EACCES, `${action.path} is read-only`);
  }
}

function reopenSyntheticAlias(
  ctx: StagedOpenContext,
  spec: StageGuestFdSpec,
  action: StagedOpenAction,
  file: SyntheticFileName,
  trailingSlash: boolean,
): StagedOpenResult {
  rejectSyntheticWrite(action);
  const rights = intersectNonFileOrThrow(spec, action, RIGHT_FD_READ | RIGHT_FD_WRITE);
  return {
    ofd: openSyntheticFile(ctx, action, file, trailingSlash),
    rights: action.rights,
    retain: false,
    wasiRightsBase: rights.base,
    wasiRightsInheriting: rights.inheriting,
  };
}

function reopenVirtualAlias(
  ctx: StagedOpenContext,
  spec: StageGuestFdSpec,
  entryOfd: CanonicalOfd,
  entryRights: bigint,
  meta: StagedVirtualOfdMeta,
  action: StagedOpenAction,
  trailingSlash: boolean,
): StagedOpenResult {
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
  }
  if (meta.kind === SyntheticKind.SYNTHETIC_FILE) {
    return reopenSyntheticAlias(ctx, spec, action, meta.file, trailingSlash);
  }
  const rights = intersectNonFileOrThrow(spec, action, RIGHT_FD_READ | RIGHT_FD_WRITE);
  return {
    ofd: entryOfd,
    rights: entryRights & action.rights,
    retain: true,
    wasiRightsBase: rights.base,
    wasiRightsInheriting: rights.inheriting,
  };
}

function reopenNonVfsAlias(
  ctx: StagedOpenContext,
  spec: StageGuestFdSpec,
  action: StagedOpenAction,
  trailingSlash: boolean,
): StagedOpenResult {
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${spec.guestFd} is not a directory`);
  }
  // An inherited synthetic file opens again as a new description of the same table entry.
  if ((spec.flags & StageGuestFdFlag.IS_SYNTHETIC_FILE) !== 0) {
    const file = syntheticFileFromCode(spec.ref);
    if (file === undefined) throw new VfsErrnoError(Errno.EINVAL, "unknown synthetic file code");
    return reopenSyntheticAlias(ctx, spec, action, file, trailingSlash);
  }
  const rights = intersectNonFileOrThrow(spec, action, RIGHT_FD_READ | RIGHT_FD_WRITE);
  const ofd = makeVirtualOfd(ctx, action.path, action.nonBlock, {
    kind: "reopen-non-vfs",
    sourceIndex: spec.ref,
    fdflags: stagedOpenFdflags(action.options, action.nonBlock),
  });
  return {
    ofd,
    rights: action.rights,
    retain: false,
    wasiRightsBase: rights.base,
    wasiRightsInheriting: rights.inheriting,
  };
}

async function reopenStagedFdAlias(
  ctx: StagedOpenContext,
  guestFd: number,
  action: StagedOpenAction,
  trailingSlash: boolean,
): Promise<StagedOpenResult> {
  const spec = ctx.guestFds.get(guestFd);
  if (!spec) throw new VfsErrnoError(Errno.ENOENT, `Descriptor ${guestFd} is not open`);
  if ((spec.flags & StageGuestFdFlag.IS_VFS) === 0) {
    return reopenNonVfsAlias(ctx, spec, action, trailingSlash);
  }
  const entry = ctx.fds.get(spec.ref);
  if (!entry || entry.ofd.isClosed) {
    throw new VfsErrnoError(Errno.ENOENT, `Descriptor ${guestFd} is not open`);
  }
  const virtualMeta = ctx.virtualOfds.get(entry.ofd.id);
  if (virtualMeta) {
    return reopenVirtualAlias(
      ctx,
      spec,
      entry.ofd,
      entry.rights,
      virtualMeta,
      action,
      trailingSlash,
    );
  }
  if (entry.ofd.resource.kind === OfdResourceKind.SOCKET_END) {
    if (action.options.directory || trailingSlash) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
    }
    const liveMask = socketKernelRightsToWasiMask(entry.rights);
    const effectiveSpec: StageGuestFdSpec = {
      ...spec,
      rightsBase: spec.rightsBase & liveMask,
      rightsInheriting: spec.rightsInheriting & liveMask,
    };
    const rights = intersectNonFileOrThrow(effectiveSpec, action, RIGHT_FD_READ | RIGHT_FD_WRITE);
    return {
      ofd: entry.ofd,
      rights: entry.rights & socketWasiRightsToKernelMask(rights.base),
      retain: true,
      wasiRightsBase: rights.base,
      wasiRightsInheriting: 0n,
    };
  }
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${guestFd} is not a VFS file`);
  }
  const sourceFile = entry.ofd.resource.file;
  const stat = await sourceFile.stat();
  if (stat.kind === NodeKinds.DIRECTORY) {
    const write =
      action.options.access === OpenAccess.WRITE || action.options.access === OpenAccess.READWRITE;
    const intent = {
      create: action.options.create === true,
      truncate: action.options.truncate === true,
      write,
    };
    if (refusesDirectoryOpen(intent)) {
      throw new VfsErrnoError(Errno.EISDIR, "Cannot create, truncate or write a directory");
    }
    const rights = intersectNonFileOrThrow(spec, action, RIGHT_FD_WRITE);
    return {
      ofd: entry.ofd,
      rights: entry.rights & action.rights,
      retain: true,
      wasiRightsBase: rights.base,
      wasiRightsInheriting: rights.inheriting,
    };
  }
  if (action.options.directory || trailingSlash) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
  }
  const modeRights = resolveFileAliasModeRights(
    spec.rightsBase,
    spec.rightsInheriting,
    action.wasiRightsBase,
    0n,
    true,
  );
  if (typeof modeRights === "number") {
    throw new VfsErrnoError(Errno.EACCES, "Descriptor alias lacks mode-mutation right");
  }
  // The name links to an open file, so O_CREAT opens it without creating anything, and O_EXCL
  // without O_CREAT means nothing. The reopen itself takes neither flag.
  const reopenOptions = { ...action.options, create: false, exclusive: false };
  const reopened = await reopenOpenFile(ctx.engine, sourceFile, reopenOptions, ctx.caller);
  const ofd = new CanonicalOfd(
    { kind: "vfs", file: reopened },
    {
      label: action.path,
      nonBlock: action.nonBlock,
      pinRegistry: ctx.pinRegistry,
      onLastFdClosed: ctx.onLastFdClosed,
      onLastRef: ctx.onLastRef,
    },
  );
  return {
    ofd,
    rights: action.rights,
    retain: false,
    wasiRightsBase: modeRights.base,
    wasiRightsInheriting: 0n,
  };
}

/**
 * Resolve and open a staged `addopen` action through the ordinary guest open namespace
 * (`/dev/null`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/N`, `/proc/self/fd/N`,
 * and the synthetic `/etc` files) against the staged descriptor table and root namespace.
 */
export async function openInStagedNamespace(
  ctx: StagedOpenContext,
  action: StagedOpenAction,
): Promise<StagedOpenResult> {
  // Linux's build_open_flags refuses O_CREAT | O_DIRECTORY before any lookup, as path_open does.
  if (action.options.create && action.options.directory) {
    throw new VfsErrnoError(Errno.EINVAL, "O_CREAT with O_DIRECTORY");
  }
  if (!action.path) throw new VfsErrnoError(Errno.ENOENT, "Empty path");
  const host = ctx.engine.wasiOpsHost();
  const rootPolicy = host.policyFor(ctx.caller, false, undefined, true);
  const rootMount = rootPolicy.rootMount;
  const rootRecord = await rootMount.driver.getattr(ctx.caller, rootPolicy.rootDir);
  let start: WalkNode;
  if (action.path.startsWith("/") || !ctx.cwd) {
    start = {
      prefix: "",
      kind: NodeKinds.DIRECTORY,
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
  if (outcome.kind === SyntheticKind.NULL_DEVICE) {
    return {
      ofd: openNullDevice(ctx, action, outcome.trailingSlash),
      rights: action.rights,
      retain: false,
      wasiRightsBase: action.wasiRightsBase,
      wasiRightsInheriting: 0n,
    };
  }
  if (outcome.kind === SyntheticKind.SYNTHETIC_FILE) {
    return {
      ofd: openSyntheticFile(ctx, action, outcome.file, outcome.trailingSlash),
      rights: action.rights,
      retain: false,
      wasiRightsBase: action.wasiRightsBase & ~RIGHT_FD_WRITE,
      wasiRightsInheriting: 0n,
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
  let isDir = false;
  try {
    isDir = (await file.stat()).kind === NodeKinds.DIRECTORY;
  } catch (err) {
    // The failed open never became a descriptor, so the caller's record locks stay.
    await file.close({ skipPosixRelease: true }).catch(() => {});
    throw err;
  }
  const ofd = new CanonicalOfd(
    { kind: "vfs", file },
    {
      label: action.path,
      nonBlock: action.nonBlock,
      pinRegistry: ctx.pinRegistry,
      onLastFdClosed: ctx.onLastFdClosed,
      onLastRef: ctx.onLastRef,
    },
  );
  return {
    ofd,
    rights: action.rights,
    retain: false,
    wasiRightsBase: action.wasiRightsBase,
    wasiRightsInheriting: isDir ? action.wasiRightsInheriting : 0n,
  };
}

/** Final staged kernel or virtual descriptor returned by `STAGE_CONTEXT` for guest binding synthesis. */
export type StageVfsEntry =
  | {
      readonly fd: number;
      readonly resource: "file" | "directory" | "socket";
      readonly rights: bigint;
      readonly wasiRightsBase?: bigint;
      readonly wasiRightsInheriting?: bigint;
    }
  | {
      readonly fd: number;
      readonly resource: "null-device";
      readonly rights: bigint;
      readonly fdflags: number;
      readonly virtualGroup: number;
      readonly wasiRightsBase?: bigint;
      readonly wasiRightsInheriting?: bigint;
    }
  | {
      readonly fd: number;
      readonly resource: "synthetic-file";
      readonly file: SyntheticFileName;
      readonly rights: bigint;
      readonly fdflags: number;
      readonly virtualGroup: number;
      readonly wasiRightsBase?: bigint;
      readonly wasiRightsInheriting?: bigint;
    }
  | {
      readonly fd: number;
      readonly resource: "reopen-non-vfs";
      readonly rights: bigint;
      readonly fdflags: number;
      readonly sourceIndex: number;
      readonly wasiRightsBase?: bigint;
      readonly wasiRightsInheriting?: bigint;
    };

function wasiRightsFields(pair: AliasRightsPair | undefined): {
  readonly wasiRightsBase?: bigint;
  readonly wasiRightsInheriting?: bigint;
} {
  if (!pair) return {};
  return { wasiRightsBase: pair.base, wasiRightsInheriting: pair.inheriting };
}

export async function collectStagedVfsEntries(
  fds: ProcessFdTable,
  virtualOfds: ReadonlyMap<bigint, StagedVirtualOfdMeta>,
  wasiRightsByKfd: ReadonlyMap<number, AliasRightsPair>,
): Promise<StageVfsEntry[]> {
  const vfsEntries: StageVfsEntry[] = [];
  const virtualFdsToClose: number[] = [];
  const virtualGroups = new Map<bigint, number>();
  let nextGroup = 1;
  const groupFor = (ofdId: bigint): number => {
    const existing = virtualGroups.get(ofdId);
    if (existing !== undefined) return existing;
    const assigned = nextGroup++;
    virtualGroups.set(ofdId, assigned);
    return assigned;
  };
  const entries = fds.listEntries();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const wasiRights = wasiRightsFields(wasiRightsByKfd.get(entry.fd));
    if (entry.ofd.resource.kind === OfdResourceKind.SOCKET_END) {
      vfsEntries.push({
        fd: entry.fd,
        resource: "socket",
        rights: entry.rights,
        ...wasiRights,
      });
      continue;
    }
    if (entry.ofd.resource.kind === OfdResourceKind.VFS) {
      const st = await entry.ofd.resource.file.stat();
      vfsEntries.push({
        fd: entry.fd,
        resource: st.kind === NodeKinds.DIRECTORY ? NodeKinds.DIRECTORY : NodeKinds.FILE,
        rights: entry.rights,
        ...wasiRights,
      });
      continue;
    }
    const meta = virtualOfds.get(entry.ofd.id);
    if (!meta) continue;
    virtualFdsToClose.push(entry.fd);
    if (meta.kind === SyntheticKind.NULL_DEVICE) {
      vfsEntries.push({
        fd: entry.fd,
        resource: SyntheticKind.NULL_DEVICE,
        rights: entry.rights,
        fdflags: meta.fdflags,
        virtualGroup: groupFor(entry.ofd.id),
        ...wasiRights,
      });
      continue;
    }
    if (meta.kind === SyntheticKind.SYNTHETIC_FILE) {
      vfsEntries.push({
        fd: entry.fd,
        resource: SyntheticKind.SYNTHETIC_FILE,
        file: meta.file,
        rights: entry.rights,
        fdflags: meta.fdflags,
        virtualGroup: groupFor(entry.ofd.id),
        ...wasiRights,
      });
      continue;
    }
    vfsEntries.push({
      fd: entry.fd,
      resource: "reopen-non-vfs",
      rights: entry.rights,
      fdflags: meta.fdflags,
      sourceIndex: meta.sourceIndex,
      ...wasiRights,
    });
  }
  for (let i = 0; i < virtualFdsToClose.length; i++) {
    fds.close(virtualFdsToClose[i]!);
  }
  vfsEntries.sort((a, b) => a.fd - b.fd);
  return vfsEntries;
}

export function buildStageGuestMap(
  specs: readonly StageGuestFdSpec[] | undefined,
): Map<number, StageGuestFdSpec> {
  const map = new Map<number, StageGuestFdSpec>();
  if (!specs) return map;
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    map.set(spec.guestFd, spec);
  }
  return map;
}

export function applyGuestDup2(
  guestFds: Map<number, StageGuestFdSpec>,
  oldFd: number,
  newFd: number,
  kernelFd: number | undefined,
): void {
  const source = guestFds.get(oldFd);
  if (!source) return;
  if (oldFd === newFd && kernelFd === undefined) return;
  guestFds.set(newFd, {
    guestFd: newFd,
    flags: source.flags,
    ref: kernelFd !== undefined ? kernelFd : source.ref,
    rightsBase: source.rightsBase,
    rightsInheriting: source.rightsInheriting,
  });
}

export function applyGuestCloseFrom(guestFds: Map<number, StageGuestFdSpec>, lowFd: number): void {
  for (const fd of Array.from(guestFds.keys())) {
    if (fd >= lowFd) guestFds.delete(fd);
  }
}

export function deleteKfdRightsFrom(
  wasiRightsByKfd: Map<number, AliasRightsPair>,
  lowFd: number,
): void {
  for (const fd of Array.from(wasiRightsByKfd.keys())) {
    if (fd >= lowFd) wasiRightsByKfd.delete(fd);
  }
}
