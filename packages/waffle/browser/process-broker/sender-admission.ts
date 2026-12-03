import { filesystemIdentity } from "./descriptor-transport.js";
import { isVfsIdentityRevoked as isRevoked } from "../../vfs/runtime-bridge.js";
import {
  reportProcessAdmission,
  type ProcessAdmissionEvent,
  type ProcessAdmissionObserver,
} from "../../proc/admission.js";
import { controlStore } from "../../proc/control.js";
import { isCollectedProcess } from "../../proc/directory.js";
import { readOutcome } from "../../proc/outcome.js";
import { requestSignal } from "../../proc/signals.js";
import { ProcessError, ProcessErrno, type ProcessExit } from "../../proc/types.js";
import { rejectWorkerAccess, type WorkerExecutableAccess } from "../../proc/worker-access.js";
import { rejectOwnerRequest, type WorkerProcessBroker } from "../../proc/worker-broker.js";
import {
  confirmWorkerProcessJob,
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import type { CommandScopes } from "./command-scopes.js";

export function senderRevoked(
  result: ReturnType<typeof readOutcome>,
  filesystemRevoked: boolean,
): boolean {
  return result?.kind === "signaled" || (!result && filesystemRevoked);
}

function senderRejection(
  suspended: boolean,
  sender: WorkerProcessTransport | undefined,
  result: ProcessExit | null,
  stopping: boolean,
): ProcessAdmissionEvent["reason"] {
  if (suspended) return "broker-disposed";
  if (!sender) return "unknown-sender";
  if (result?.kind === "signaled") return "sender-signaled";
  if (stopping) return "external-rejection";
  return "sender-revoked";
}

interface SenderHost {
  suspended(): boolean;
  keepsDirectory(directory: string): boolean;
  accessFor(pid: number): WorkerExecutableAccess;
  revoke(pid: number, directory: string): void;
  discardCodec(): WorkerDescriptorCodec;
  quiesceUnstarted(transport: WorkerProcessTransport): Promise<void>;
  retireRejectedCommand(transport: WorkerProcessTransport): Promise<void>;
  report(error: unknown): void;
}

/** Authenticates ingress and retains rejected-transfer cleanup through settlement. */
export class SenderAdmission {
  private readonly rejectedTransfers = new Map<string, Promise<void>>();

  constructor(
    private readonly transport: WorkerProcessBroker,
    private readonly commands: CommandScopes,
    private readonly options: { onProcessAdmission?: ProcessAdmissionObserver },
    private readonly host: SenderHost,
  ) {}

  rejections(): Iterable<Promise<void>> {
    return this.rejectedTransfers.values();
  }

  authorize(
    message: WorkerProcessMessage,
    senderPid: number,
  ): { transport: WorkerProcessTransport | undefined; result: ProcessExit | null } | undefined {
    this.traceSpawn(message, "received");
    const sender = this.transport.getIdentity(senderPid);
    const consumingReceipt =
      message.operation === "reap-job" || message.operation === "reap-process";
    let filesystemRevoked = false;
    if (sender && !consumingReceipt) {
      try {
        // Ordinary exit claims its outcome before reap revokes the filesystem.
        // Sample revocation first so a new reap cannot pair with an old running outcome.
        filesystemRevoked = isRevoked(filesystemIdentity(sender));
      } catch (error) {
        // Sender validation owns rejection cleanup for incoming transferred resources.
        this.rejectMessage(message, senderPid, "sender-revoked");
        throw error;
      }
    }
    let result: ReturnType<typeof readOutcome> = null;
    try {
      if (sender) result = readOutcome(workerProcessState(sender).signals.outcome);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
    const retainedNotice = !sender && this.retainedSenderNotice(message, senderPid);
    const revoked = !consumingReceipt && senderRevoked(result, filesystemRevoked);
    const stopping = this.commandMessageStopped(message);
    if ((!sender && !retainedNotice) || this.host.suspended() || revoked || stopping) {
      this.rejectMessage(
        message,
        senderPid,
        senderRejection(this.host.suspended(), sender, result, stopping),
      );
      return;
    }
    return { transport: sender, result };
  }

  private retainedSenderNotice(message: WorkerProcessMessage, senderPid: number): boolean {
    // A notice can outlive its sender's row. The adopted directory and captured PID
    // authenticate the notice even if another process now occupies the sender's old slot.
    if (
      message.operation !== "spawn" &&
      message.operation !== "reap-job" &&
      message.operation !== "reap-process"
    )
      return false;
    const directory = workerProcessDirectoryId(message.transport);
    if (!this.host.keepsDirectory(directory)) return false;
    if (message.operation !== "spawn") return message.transport.pid === senderPid;
    try {
      return workerProcessState(message.transport).parentPid === senderPid;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      return false;
    }
  }
  private commandMessageStopped(message: WorkerProcessMessage): boolean {
    if (message.operation !== "spawn" && message.operation !== "exec") return false;
    try {
      return this.commands.admissionClosed(message.transport);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      return false;
    }
  }
  async accessMessage(
    message: Extract<WorkerProcessMessage, { operation: "access" | "access-cancel" }>,
    senderPid: number,
    sender: WorkerProcessTransport | undefined,
    result: ProcessExit | null,
  ): Promise<void> {
    if (
      !sender ||
      result ||
      workerProcessState(message.transport).pid !== senderPid ||
      workerProcessDirectoryId(sender) !== workerProcessDirectoryId(message.transport)
    ) {
      this.rejectMessage(message, senderPid, "wrong-sender");
      return;
    }
    await this.host.accessFor(senderPid).handle(message, sender);
  }
  rejectRuntimeMessage(
    message: WorkerProcessMessage,
    senderPid?: number,
    reason: ProcessAdmissionEvent["reason"] = "external-rejection",
  ): void {
    this.traceSpawn(message, "received");
    this.rejectMessage(message, senderPid, reason);
  }
  traceProcess(
    identity: Pick<ProcessAdmissionEvent, "pid" | "parentPid" | "job">,
    stage: ProcessAdmissionEvent["stage"],
    reason?: ProcessAdmissionEvent["reason"],
  ): void {
    if (!this.options.onProcessAdmission) return;
    const transport = this.transport.getIdentity(identity.pid);
    reportProcessAdmission(
      this.options.onProcessAdmission,
      identity,
      stage,
      reason,
      transport ? workerProcessDirectoryId(transport) : undefined,
    );
  }
  private traceSpawn(
    message: WorkerProcessMessage,
    stage: ProcessAdmissionEvent["stage"],
    reason?: ProcessAdmissionEvent["reason"],
  ): void {
    if (message.operation !== "spawn" || !this.options.onProcessAdmission) return;
    try {
      reportProcessAdmission(
        this.options.onProcessAdmission,
        workerProcessState(message.transport),
        stage,
        reason,
        workerProcessDirectoryId(message.transport),
      );
    } catch (error) {
      if (
        !(error instanceof ProcessError) ||
        (error.errno !== ProcessErrno.SRCH && error.errno !== ProcessErrno.CHILD)
      )
        throw error;
    }
  }
  private rejectMessage(
    message: WorkerProcessMessage,
    senderPid: number | undefined,
    reason: ProcessAdmissionEvent["reason"],
  ): void {
    if (message.operation === "exec") {
      void this.transport
        .rejectExec(message, new ProcessError(ProcessErrno.SRCH, "exec sender is unavailable"))
        .catch((error) => this.host.report(error));
      return;
    }
    if (message.operation === "access" || message.operation === "access-cancel") {
      rejectWorkerAccess(message);
      return;
    }
    if (message.operation === "request") {
      rejectOwnerRequest(message);
      return;
    }
    if (message.operation === "reap-job") {
      if (!this.host.suspended() && senderPid !== undefined)
        void this.transport.handle(message, senderPid).catch((error) => this.host.report(error));
      return;
    }
    if (message.operation !== "spawn") return;
    const transport = message.transport;
    let state: ReturnType<typeof workerProcessState>;
    try {
      state = workerProcessState(transport);
    } catch (error) {
      if (
        error instanceof ProcessError &&
        (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
      )
        return;
      throw error;
    }
    const directory = workerProcessDirectoryId(transport);
    const key = `${directory}:${state.pid}`;
    if (this.transport.getIdentity(state.pid, directory) || this.rejectedTransfers.has(key)) {
      this.traceSpawn(message, "dropped", "already-registered");
      return;
    }
    this.traceSpawn(message, "rejected", reason);
    requestSignal(state.signals, 9);
    this.host.revoke(state.pid, workerProcessDirectoryId(transport));
    let resolve!: () => void, reject!: (error: unknown) => void;
    const pending = new Promise<void>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    this.rejectedTransfers.set(key, pending);
    void this.commands
      .trackTransfer(transport, () => this.releaseRejectedTransfer(transport))
      .then(resolve, reject);
    void pending.then(
      () => this.rejectedTransfers.delete(key),
      (error) => this.host.report(error),
    );
  }
  private async releaseRejectedTransfer(transport: WorkerProcessTransport): Promise<void> {
    const errors: unknown[] = [];
    const codec = this.host.discardCodec();
    for (const token of transport.resources) {
      try {
        codec.discard(token);
      } catch (error) {
        errors.push(error);
        this.host.report(error);
      }
    }
    wakeWorkerProcess(transport);
    await this.host.quiesceUnstarted(transport);
    const scope = this.commands.contains(transport);
    if (errors.length) {
      if (scope) throw new AggregateError(errors, "Rejected spawn descriptor cleanup failed");
      return;
    }
    if (scope) await this.host.retireRejectedCommand(transport);
    controlStore(workerProcessState(transport).confirmed, 0, 1);
    confirmWorkerProcessJob(transport);
  }
}
