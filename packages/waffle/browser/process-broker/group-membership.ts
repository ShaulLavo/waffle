import { checkGuestImage } from "./guest-admission.js";
import type {
  MemberLease,
  MemoryGroupHandle,
  MemoryGroupSnapshot,
  MemoryGroups,
} from "../../group/state.js";
import { issuedGroupState, requireGroupPlan } from "../../link/issuance.js";
import type { SharedLinkPlan } from "../../link/image.js";
import { GroupPlan, type Headroom } from "../../memory/reservations.js";
import { controlLoad } from "../../proc/control.js";
import { directoryProcesses } from "../../proc/directory.js";
import type { ProcessObservationSource } from "../../proc/observation.js";
import { readOutcome } from "../../proc/outcome.js";
import { ProcessErrno, ProcessError, ObservationSourceKind } from "../../proc/types.js";
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import type {
  BrowserProcessBrokerOptions,
  MemoryGroupLaunch,
  RootMemoryGroupMember,
} from "./contracts.js";
import { GroupAdmission } from "./group-admission.js";
import { observationKey, type NativeStopHandle } from "./native-consumers.js";
import type { RootDirectories } from "./root-directories.js";
import { ExecutionKind } from "../../proc/registry.js";
import { objectFreeze } from "../../proc/intrinsics/core.js";

/** Whether a process is a not-yet-committed fork child or a live group member. */
export const GroupIntent = objectFreeze({ PENDING: "pending", CURRENT: "current" });
export type GroupIntent = (typeof GroupIntent)[keyof typeof GroupIntent];

interface GroupHost {
  suspended(): boolean;
  /** True once the process owner Worker is proven stopped AND its authority lane is fenced. */
  ownerProvenClosed(): boolean;
  controllerNativeStopFor(pid: number): NativeStopHandle | undefined;
  rootStopped(pid: number): void;
  pendingLaunches(): Iterable<{
    readonly acquiring: boolean;
    readonly observation: ProcessObservationSource;
  }>;
  hasPendingLaunch(pid: number): boolean;
  groupAcquisition(pid: number, key: string): boolean | undefined;
  groupIntent(pid: number): GroupIntent | undefined;
  acquiredProcess(pid: number): string | undefined;
  report(error: unknown): void;
}

/** Owns group joins and the exact root lease until its native consumer has stopped. */
export class GroupMembership {
  private groups?: MemoryGroups;
  private readonly rootGroups = new Map<number, MemberLease>();
  readonly #settledAcquisitions = new Set<string>();
  readonly #admission = new GroupAdmission(
    (directory) => this.groupIntentsSettled(directory),
    () => this.settleStopping(),
    (error) => this.host.report(error),
    (directory) => this.directoryProvenClosed(directory),
  );

  constructor(
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      "table" | "reservations" | "memoryGroups"
    >,
    private readonly rootDirectories: RootDirectories,
    private readonly host: GroupHost,
  ) {}

  pendingAcquisition(observation: ProcessObservationSource): void {
    this.#settledAcquisitions.delete(observationKey(observation));
  }

  acquired(observation: ProcessObservationSource): void {
    this.#settledAcquisitions.add(observationKey(observation));
  }

  settleStopping(): void {
    this.groups?.settleStopping();
  }

  retrySeals(): void {
    this.groups?.settleStopping();
  }

  unsettled(): number {
    return this.groups?.unsettled() ?? 0;
  }

  unendedGroups(): number {
    return this.groups?.unended() ?? 0;
  }

  closeWatches(): void {
    this.#settledAcquisitions.clear();
    this.#admission.close();
  }

  /** Only the native root consumer is bound. Independent captureRootStop helpers are excluded. */
  bindRoot(pid: number, handle: NativeStopHandle): NativeStopHandle {
    const group = this.rootGroups.get(pid);
    if (group) handle.bindGroup(group);
    return handle;
  }
  /** The group whose launched member runs as `pid`. Trusted embedder use only. */
  groupOf(pid: number): MemoryGroupHandle | undefined {
    return this.groups?.groupOf(pid);
  }
  /** Owner-side counters for every live group on this page. */
  snapshot(): readonly MemoryGroupSnapshot[] {
    return this.groups?.snapshot() ?? [];
  }
  /** Admit an adopted runtime root before posting its worker request. Successful disposal
   * stop of a root with `stop`, or the embedder's `stopped()`, settles it once. */
  admitRoot(
    pid: number,
    program: { readonly module: WebAssembly.Module; readonly linkPlan: SharedLinkPlan },
    join: MemoryGroupLaunch = "new",
  ): RootMemoryGroupMember {
    checkGuestImage(this.options.table, pid);
    requireGroupPlan(program?.module, program?.linkPlan);
    if (this.host.suspended()) throw new Error("Process broker is disposed");
    const transport = this.rootDirectories.transportFor(pid);
    if (!transport) throw new Error(`Unknown runtime root ${pid}`);
    if (this.rootGroups.has(pid)) throw new Error(`Root ${pid} already has a memory group`);
    const ticket = this.options.reservations.admit({
      pid,
      executable: "root memory group",
      guest: { kind: "group" },
      group:
        join === "new"
          ? {
              create: this.options.reservations.sizing.groupShape(
                this.options.memoryGroups?.maximumPages,
              ),
            }
          : GroupPlan.JOIN,
      connection: false,
      controls: false,
    });
    let lease: MemberLease | undefined;
    let bootstrap: ReturnType<MemberLease["launch"]> | undefined;
    try {
      const admitted = (lease = this.admitMember(pid, transport, join, ticket.group));
      // Finish bootstrap preparation before committing ownership of the external member.
      admitted.group.buffer();
      const { request, transfer } = (bootstrap = admitted.launch());
      ticket.launched();
      this.host.controllerNativeStopFor(pid)?.bindGroup(admitted);
      this.rootGroups.set(pid, admitted);
      return Object.freeze({
        group: admitted.group,
        request,
        transfer: Object.freeze(transfer),
        terminating: (terminated?: unknown) => admitted.stopRequested(terminated),
        stopped: () => this.settleRoot(pid, admitted),
      });
    } catch (error) {
      // No bootstrap request escaped, so no external agent can hold this incarnation.
      bootstrap?.request.port.close();
      lease?.unpublished();
      ticket.abort();
      throw error;
    }
  }
  /** A settled root lease must not keep its group's backing reachable; debt stays tracked. */
  settleRoot(pid: number, lease: MemberLease): void {
    lease.stopped();
    if (!lease.settled() || this.rootGroups.get(pid) !== lease) return;
    this.host.rootStopped(pid);
    if (this.rootGroups.get(pid) === lease) this.rootGroups.delete(pid);
  }
  admitMember(
    pid: number,
    transport: WorkerProcessTransport,
    join: MemoryGroupLaunch,
    headroom: Headroom | null = null,
  ): MemberLease {
    // Every admission path passed `requireGroupPlan`, whose preparation loaded group state.
    const GroupState = issuedGroupState();
    const groups = (this.groups ??= new GroupState(
      this.options.memoryGroups,
      this.options.reservations.groups,
      this.options.reservations.sizing,
    ));
    const target =
      join === "inherit" ? groups.groupOf(workerProcessState(transport).parentPid) : join;
    if (!target) throw new ProcessError(ProcessErrno.SRCH, "parent has no memory group");
    const directory = transport.directory;
    return groups.admit(pid, workerProcessDirectoryId(transport), target, headroom, () =>
      this.#admission.commit(directory),
    );
  }

  private directoryProvenClosed(directory: SharedArrayBuffer): boolean {
    if (!this.host.suspended() || !this.host.ownerProvenClosed()) return false;
    const domain = Atomics.load(new BigInt64Array(directory, 8, 1), 0);
    const sameDirectory = (source: ProcessObservationSource) =>
      (source.kind === ObservationSourceKind.DIRECTORY ||
        source.kind === ObservationSourceKind.DIRECTORY_PRESET) &&
      Atomics.load(new BigInt64Array(source.directory, 8, 1), 0) === domain;
    for (const launch of this.host.pendingLaunches())
      if (launch.acquiring && sameDirectory(launch.observation)) return false;
    for (const state of directoryProcesses(directory)) {
      const key = `directory:${domain}:${state.slot}:${state.pid}`;
      if (this.host.groupAcquisition(state.pid, key) === true) return false;
    }
    return true;
  }

  private groupIntentsSettled(directory: SharedArrayBuffer): boolean {
    const domain = Atomics.load(new BigInt64Array(directory, 8, 1), 0);
    const domainWords = new Uint32Array(directory, 8, 2);
    const lifetimeDomain = `${domainWords[0]}:${domainWords[1]}`;
    const sameDirectory = (source: ProcessObservationSource) =>
      (source.kind === ObservationSourceKind.DIRECTORY ||
        source.kind === ObservationSourceKind.DIRECTORY_PRESET) &&
      Atomics.load(new BigInt64Array(source.directory, 8, 1), 0) === domain;
    for (const launch of this.host.pendingLaunches())
      if (launch.acquiring && sameDirectory(launch.observation)) return false;
    for (const state of directoryProcesses(directory)) {
      const key = `directory:${domain}:${state.slot}:${state.pid}`;
      const root = this.rootDirectories.transportFor(state.pid);
      if (root && observationKey(root) === key) continue;
      const acquiring = this.host.groupAcquisition(state.pid, key);
      if (acquiring) return false;
      if (acquiring === false) continue;
      if (this.#settledAcquisitions.has(key)) continue;
      if (this.settledGroupRecord(state.pid, key)) continue;
      if (
        controlLoad(state.confirmed) &&
        this.host.acquiredProcess(state.pid) !== `${lifetimeDomain}:${state.slot}:${state.pid}`
      )
        continue;
      return false;
    }
    return true;
  }

  private settledGroupRecord(pid: number, key: string): boolean {
    const record = this.options.table.get(pid);
    if (!record || observationKey(record.observation) !== key) return false;
    // A selected outcome prevents the not-yet-invoked adapter from ever acquiring a member.
    return (
      record.image.execution?.kind === ExecutionKind.HOST ||
      (record.image.nativeAcquisition.kind === "not-invoked" && !!readOutcome(record.outcome))
    );
  }

  checkReplacement(pid: number, _directory: string, buffer: SharedArrayBuffer): void {
    for (const state of directoryProcesses(buffer)) {
      if (state.pid === pid) continue;
      if (this.host.hasPendingLaunch(state.pid))
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "same-directory adapter acquisition is unresolved",
        );
      if (this.rootDirectories.transportFor(state.pid)) continue;
      const intent = this.host.groupIntent(state.pid);
      if (intent === GroupIntent.PENDING)
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "same-directory adapter acquisition is unresolved",
        );
      if (intent === GroupIntent.CURRENT) continue;
      const image = this.options.table.get(state.pid)?.image;
      if (image?.execution?.kind === ExecutionKind.HOST) continue;
      if (controlLoad(state.confirmed) && this.host.acquiredProcess(state.pid) === undefined)
        continue;
      throw new ProcessError(ProcessErrno.NOTSUP, "same-directory group intent is unresolved");
    }
  }
}
