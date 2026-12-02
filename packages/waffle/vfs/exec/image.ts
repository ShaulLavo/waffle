import { Errno, VfsErrnoError } from "../errno.js";
import type { ProcessImageHandle } from "../kernel/process-table.js";
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  type KernelProcessTable,
} from "../kernel/index.js";
import type { VfsRootedFilesystem } from "../rooted.js";
import type { CapturedImageLease } from "../types.js";
import type { AdmittedExecutable } from "./admission.js";

export const WAFFLE_RESOURCE_PREOPEN_NAME = "waffle:resources";
export const WAFFLE_RESOURCE_FD_ENV = "WAFFLE_RESOURCE_FD";

/**
 * Refcounted process executable image binding (Spec §11.2 & §11.3):
 * Owns the pinned `AdmittedExecutable` (`CapturedImageLease` + compiled `WebAssembly.Module`).
 * Retained across `fork()` and retired cleanly after `exec()` or process exit.
 */
export class ProcessImageBinding implements ProcessImageHandle {
  readonly admitted: AdmittedExecutable;
  readonly exeLease: CapturedImageLease;
  readonly resolvedPath: Uint8Array;
  readonly resourceRoot: VfsRootedFilesystem | undefined;

  private refs = 1;
  private released = false;

  constructor(admitted: AdmittedExecutable) {
    this.admitted = admitted;
    this.exeLease = admitted.lease.imageLease;
    this.resolvedPath = admitted.lease.resolvedPath;
    this.resourceRoot = admitted.lease.resourceRoot;
  }

  get refCount(): number {
    return this.refs;
  }

  get isReleased(): boolean {
    return this.released;
  }

  retain(): void {
    if (this.released) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot retain a released ProcessImageBinding");
    }
    this.refs++;
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.refs--;
    if (this.refs > 0) return;
    this.released = true;
    await this.admitted.release();
  }
}

export interface ExecImageOptions {
  readonly comm: string;
  readonly cmdline?: readonly string[];
  /** Optional explicit `resourceRoot` override (if not already attached to `admitted.lease`). */
  readonly resourceRoot?: VfsRootedFilesystem;
}

export interface ExecImageResult {
  readonly binding: ProcessImageBinding;
  /** Installed read-only `waffle:resources` directory capability FD (advisory `WAFFLE_RESOURCE_FD`). */
  readonly resourceFd: number | undefined;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Atomically transition a running process to a newly admitted Wasm executable image (Spec §11.2–§11.3):
 * - Runs AFTER candidate admission & compilation have succeeded (failed exec never mutates process!).
 * - Applies `FD_CLOEXEC`, removes any prior `waffle:resources` preopen FD, installs the new read-only
 *   `waffle:resources` directory capability FD (`FD_RIGHT_READ | FD_RIGHT_STAT`, `cloexec: false`),
 *   updates `/proc/<pid>/exe` to point to the pinned `CapturedImageLease`, and retires the old image.
 */
export async function execProcessImage(
  processTable: KernelProcessTable,
  pid: number,
  admitted: AdmittedExecutable,
  options: ExecImageOptions,
): Promise<ExecImageResult> {
  const proc = processTable.requireProcess(pid);
  const resourceRoot = options.resourceRoot ?? admitted.lease.resourceRoot;
  const binding = new ProcessImageBinding(admitted);
  const prevResourceFd = proc.resourceFd;

  // Apply FD_CLOEXEC, swap imageBinding (releasing old binding), and bump procfs generation
  await processTable.execProcess(pid, {
    comm: options.comm,
    cmdline: options.cmdline ?? admitted.argv,
    exePath: admitted.lease.resolvedPath,
    imageBinding: binding,
  });

  // Remove stale resource preopen from previous image if still open
  if (prevResourceFd !== undefined && proc.fds.get(prevResourceFd) !== undefined) {
    await proc.fds.close(prevResourceFd).catch(() => {});
  }

  let resourceFd: number | undefined;
  if (resourceRoot) {
    // Retain the ProcessImageBinding from the dir_cap OFD so dup'd/forked FDs keep the
    // pinned generation root alive until both the image and all resource FDs have closed!
    const ownedByBinding = resourceRoot === admitted.lease.resourceRoot;
    if (ownedByBinding) binding.retain();
    const capOfd = new CanonicalOfd(
      {
        kind: "dir_cap",
        root: resourceRoot,
        preopenName: WAFFLE_RESOURCE_PREOPEN_NAME,
        ...(ownedByBinding ? { onClose: () => binding.release() } : {}),
      },
      { label: WAFFLE_RESOURCE_PREOPEN_NAME },
    );
    try {
      resourceFd = proc.fds.install(capOfd, {
        minFd: 3,
        cloexec: false,
        rights: FD_RIGHT_READ | FD_RIGHT_STAT,
      });
    } catch (err) {
      await capOfd.drop().catch(() => {});
      throw err;
    }
  }
  proc.resourceFd = resourceFd;

  const env: Record<string, string> = {};
  if (resourceFd !== undefined) {
    env[WAFFLE_RESOURCE_FD_ENV] = String(resourceFd);
  }
  return { binding, resourceFd, env };
}

/** Retrieve the pinned `waffle:resources` `VfsRootedFilesystem` from a process's FD table (never trusts number alone). */
export function resolveProcessResourceRoot(
  processTable: KernelProcessTable,
  pid: number,
  fd: number,
): VfsRootedFilesystem {
  const proc = processTable.requireProcess(pid);
  const entry = proc.fds.require(fd, FD_RIGHT_READ);
  if (entry.ofd.resource.kind !== "dir_cap") {
    throw new VfsErrnoError(
      Errno.ENOTDIR,
      `Descriptor ${fd} is not a directory capability preopen`,
    );
  }
  return entry.ofd.resource.root;
}
