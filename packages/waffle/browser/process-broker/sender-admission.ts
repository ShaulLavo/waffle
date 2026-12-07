import { filesystemIdentity } from "./descriptor-transport.js";
import { isVfsIdentityRevoked as isRevoked } from "../../vfs/runtime-bridge.js";
import {
  reportProcessAdmission,
  type ProcessAdmissionEvent,
  type ProcessAdmissionObserver,
} from "../../proc/admission.js";
import { isCollectedProcess } from "../../proc/directory.js";
import { readOutcome } from "../../proc/outcome.js";
import { ProcessError, ProcessErrno, type ProcessExit } from "../../proc/types.js";
import { rejectWorkerAccess, type WorkerExecutableAccess } from "../../proc/worker-access.js";
import type { WorkerProcessBroker } from "../../proc/worker-broker.js";
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import type { CommandScopes } from "./command-scopes.js";
import { rejectForkExecResolve } from "./fork-precommit.js";

export function senderRevoked(
  result: ReturnType<typeof readOutcome>,
  filesystemRevoked: boolean,
): boolean {
  return result?.kind === "signaled" || (!result && filesystemRevoked);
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
  constructor(
    private readonly transport: WorkerProcessBroker,
    private readonly commands: CommandScopes,
    private readonly options: { onProcessAdmission?: ProcessAdmissionObserver },
    private readonly host: SenderHost,
  ) {}

  authorize(
    message: WorkerProcessMessage,
    senderPid: number,
  ): { transport: WorkerProcessTransport | undefined; result: ProcessExit | null } | undefined {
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
        this.rejectMessage(message, senderPid);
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
      this.rejectMessage(message, senderPid);
      return;
    }
    return { transport: sender, result };
  }

  private retainedSenderNotice(message: WorkerProcessMessage, senderPid: number): boolean {
    // A notice can outlive its sender's row. The adopted directory and captured PID
    // authenticate the notice even if another process now occupies the sender's old slot.
    if (message.operation !== "reap-job" && message.operation !== "reap-process") return false;
    const directory = workerProcessDirectoryId(message.transport);
    if (!this.host.keepsDirectory(directory)) return false;
    return message.transport.pid === senderPid;
  }
  private commandMessageStopped(message: WorkerProcessMessage): boolean {
    if (message.operation !== "exec" && message.operation !== "fork-exec-resolve") return false;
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
      this.rejectMessage(message, senderPid);
      return;
    }
    await this.host.accessFor(senderPid).handle(message, sender);
  }
  rejectRuntimeMessage(message: WorkerProcessMessage, senderPid?: number): void {
    this.rejectMessage(message, senderPid);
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
  private rejectMessage(message: WorkerProcessMessage, senderPid: number | undefined): void {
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
    if (message.operation === "fork-exec-resolve") {
      rejectForkExecResolve(message);
      return;
    }
    if (message.operation === "reap-job") {
      if (!this.host.suspended() && senderPid !== undefined)
        void this.transport.handle(message, senderPid).catch((error) => this.host.report(error));
      return;
    }
  }
}
