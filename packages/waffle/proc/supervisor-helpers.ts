import { allocateSharedControl } from "../memory/control.ts";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  descriptorKernelFd,
  type Descriptor,
} from "../core/descriptors.js";
import { TaggedCells, type ControlCells } from "./control.js";
import { isInt32Array, isSharedArrayBuffer } from "./intrinsics/host.js";
import type { ProcessRetirementOptions } from "./process-retirement.js";
import type { ExecutableRegistry, ResolvedExecutable } from "./registry.js";
import type { ProcessTable } from "./table.js";
import {
  ProcessErrno,
  ProcessError,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSearchPath,
  snapshotSpawnWorker,
  type CommandProcessContext,
  type DescriptorBinding,
  type ProcessContext,
  type ProcessHandle,
  type SpawnRequest,
  type SpawnReservation,
} from "./types.js";

export interface SupervisorOptions extends ProcessRetirementOptions {
  registry: ExecutableRegistry;
  launch(context: ProcessContext): ProcessHandle | Promise<ProcessHandle>;
  launchCommand?(context: CommandProcessContext): ProcessHandle | Promise<ProcessHandle>;
  table?: ProcessTable;
  /** The image owner joins its exact accepted adapter handle and native resources before release. */
  stopImage?(pid: number, generation: number, active: () => boolean): Promise<void>;
  /** Synchronous owner transition after full resolution, before irreversible signal reset. */
  commitReplacement?(
    pid: number,
    generation: number,
    resolved: ResolvedExecutable,
  ): { rollback(): void } | undefined;
  /** Owner-serialized exec-commit for a fenced generation; resolves to fatal signal or 0. */
  commitExec?(pid: number, generation: number): Promise<number>;
  /** Owner-serialized catchable signal delivery for a managed directory-backed process. */
  deliverSignal?(pid: number, signal: number): void;
  /** Owner-serialized job-wide signal delivery (including SIGKILL) for a directory-backed job. */
  deliverJobSignal?(jobId: number, signal: number): void;
  replacementFailed?(pid: number, error: unknown): void;
  staleImage?(pid: number, generation: number): void;
  /** Cleanup failures are diagnostics, never a reason to leave peers blocked or skip teardown. */
  onError?(error: unknown): void;
  /** Fails closed on new process admission once program rollback/uninstall leaves dirty state. */
  assertProgramsCoherent?(): void;
}

export interface RootProcessOptions extends SpawnReservation {
  /** Initial root cwd; omitted roots explicitly start at /. */
  cwd?: string;
  descriptors?: DescriptorTable;
  foreground?: boolean;
}

export function signalWord(source?: ControlCells | SharedArrayBuffer): ControlCells {
  const word =
    source instanceof TaggedCells || isInt32Array(source)
      ? source
      : new Int32Array(source ?? allocateSharedControl(4));
  if (!isSharedArrayBuffer(word.buffer) || word.length !== 1)
    throw new TypeError("signal word must be one shared int32");
  return word;
}

export function validFd(fd: number): boolean {
  return Number.isInteger(fd) && fd >= 0 && fd <= MAX_DESCRIPTOR;
}

export function snapshot(
  spec: SpawnRequest,
  selection: Pick<SpawnRequest, "job" | "jobLifetime">,
): Readonly<SpawnRequest> {
  const searchPath = checkedSearchPath(spec.searchPath, spec.executable);
  // Own all mutable request data before returning to the guest's synchronous spawn call.
  return {
    executable: spec.executable,
    processKind: checkedProcessKind(spec.processKind),
    argv: spec.argv.slice(),
    env: { ...spec.env },
    cwd: checkedProcessCwd(spec.cwd),
    job: selection.job,
    ...(selection.jobLifetime === undefined ? {} : { jobLifetime: selection.jobLifetime }),
    fds: spec.fds.map((binding) => ({ ...binding })),
    ...(spec.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(spec.signalMask === undefined ? {} : { signalMask: spec.signalMask }),
    ...(spec.signalDefault === undefined ? {} : { signalDefault: spec.signalDefault }),
    ...(searchPath === undefined ? {} : { searchPath }),
    ...(spec.unresolvedCwd ? { unresolvedCwd: true } : {}),
    ...(spec.cwdContext === undefined ? {} : { cwdContext: { ...spec.cwdContext } }),
    ...snapshotSpawnWorker(spec.worker),
  };
}

export function checkInheritedDescriptor(table: DescriptorTable, fd: number): void {
  const source = table.get(fd);
  if (!source) throw new ProcessError(ProcessErrno.BADF, `missing parent descriptor ${fd}`);
  if (source.resource.kind === "socket" && descriptorKernelFd(source) === undefined)
    throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
}

function descriptorForProcess(
  source: Descriptor,
  pid: number,
  revocations: Set<() => void>,
): Descriptor {
  const resource = source.resource;
  if ((resource.kind !== "pipe" && resource.kind !== "terminal") || !resource.forProcess)
    return source;
  const owned = resource.forProcess(pid);
  const target =
    owned === resource
      ? source
      : {
          ...source,
          resource: owned,
          description: new OpenDescription(owned, () => owned.close?.()),
        };
  if (owned.revoke) revocations.add(() => owned.revoke!());
  return target;
}

export function inheritSpawnDescriptors(
  pid: number,
  bindings: readonly DescriptorBinding[],
  parentDescriptors: DescriptorTable,
  descriptors: DescriptorTable,
  revocations: Set<() => void>,
): void {
  descriptors.shareKernelControl(parentDescriptors);
  const inherited = new Map<OpenDescription, Descriptor>();
  for (const binding of bindings) {
    const source = parentDescriptors.get(binding.parent)!;
    if (
      source.resource.kind !== "pipe" &&
      source.resource.kind !== "terminal" &&
      descriptorKernelFd(source) !== undefined
    ) {
      descriptors.inherit(binding.child, source);
      continue;
    }
    let target = inherited.get(source.description);
    if (!target) {
      target = descriptorForProcess(source, pid, revocations);
      inherited.set(source.description, target);
    }
    descriptors.inherit(binding.child, {
      ...target,
      rightsBase: source.rightsBase,
      rightsInheriting: source.rightsInheriting,
    });
  }
}

export function isMissingRecordError(error: unknown): boolean {
  return (
    error instanceof ProcessError &&
    (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
  );
}
