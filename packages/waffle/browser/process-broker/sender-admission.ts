import { filesystemIdentity } from "./descriptor-transport.js"
import { isVfsIdentityRevoked as isRevoked } from "../../vfs/runtime-bridge.js"
import {
  reportProcessAdmission,
  type ProcessAdmissionEvent,
  type ProcessAdmissionObserver,
} from "../../proc/admission.js"
import { isCollectedProcess } from "../../proc/directory.js"
import { readOutcome } from "../../proc/outcome.js"
import {
  type CommandPrograms,
  ProcessExitKind,
  ProcessError,
  ProcessErrno,
  type ProcessExit,
} from "../../proc/types.js"
import {
  createRegistryExecAccessBroker,
  rejectExecAccess,
  type ExecAccessBroker,
} from "../../proc/exec-access.js"
import type { ExecutableRegistry } from "../../proc/registry.js"
import type { ExecCaller, ProcessTable } from "../../proc/table.js"
import type { WorkerProcessBroker } from "../../proc/worker-broker.js"
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { CommandScopes } from "./command-scopes.js"
import { rejectForkExecResolve } from "./fork-precommit.js"
import { ProcOperation } from "../../proc/owner/proc-operation.js"

export function senderRevoked(
  result: ReturnType<typeof readOutcome>,
  filesystemRevoked: boolean,
): boolean {
  return result?.kind === ProcessExitKind.SIGNALED || (!result && filesystemRevoked)
}

export interface ChildExecAccessState {
  readonly active: boolean
  readonly hostPrograms: CommandPrograms | undefined
  readonly filesystemContextKey: number
}

/** Single `ExecAccessBroker` shared across root and child image generations in `BrowserProcessBroker`. */
export function createBrowserExecAccessBroker(options: {
  readonly registry: ExecutableRegistry
  readonly table: ProcessTable
  readonly commands: CommandScopes
  suspended(): boolean
  childState(pid: number, generation: number): ChildExecAccessState | undefined
}): ExecAccessBroker {
  return createRegistryExecAccessBroker({
    registry: options.registry,
    active: (sender) => {
      const child = options.childState(sender.pid, sender.generation)
      if (child) return child.active
      return !options.suspended() && !isRevoked(filesystemIdentity(sender))
    },
    commandPrograms: (sender) => {
      const child = options.childState(sender.pid, sender.generation)
      const record = options.table.get(sender.pid)
      return (
        child?.hostPrograms ??
        sender.hostPrograms ??
        record?.commandPrograms ??
        options.commands.programsFor(record?.rootPid ?? sender.pid)
      )
    },
    filesystemContextKey: (sender) =>
      options.childState(sender.pid, sender.generation)?.filesystemContextKey ??
      filesystemIdentity(sender).contextKey,
  })
}

interface SenderHost {
  suspended(): boolean
  keepsDirectory(directory: string): boolean
  accessFor(pid: number): ExecAccessBroker
  revoke(pid: number, directory: string): void
  discardCodec(): WorkerDescriptorCodec
  quiesceUnstarted(transport: WorkerProcessTransport): Promise<void>
  retireRejectedCommand(transport: WorkerProcessTransport): Promise<void>
  report(error: unknown): void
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
    caller?: ExecCaller,
  ):
    | {
        caller?: ExecCaller
        transport: WorkerProcessTransport | undefined
        result: ProcessExit | null
      }
    | undefined {
    const sender = this.transport.getIdentity(senderPid)
    const consumingReceipt =
      message.operation === ProcOperation.REAP_JOB ||
      message.operation === ProcOperation.REAP_PROCESS
    let filesystemRevoked = false
    if (sender && !consumingReceipt) {
      try {
        // Ordinary exit claims its outcome before reap revokes the filesystem.
        // Sample revocation first so a new reap cannot pair with an old running outcome.
        filesystemRevoked = isRevoked(filesystemIdentity(sender))
      } catch (error) {
        // Sender validation owns rejection cleanup for incoming transferred resources.
        this.rejectMessage(message, senderPid)
        throw error
      }
    }
    let result: ReturnType<typeof readOutcome> = null
    try {
      if (sender) result = readOutcome(workerProcessState(sender).signals.outcome)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
    const retainedNotice = !sender && this.retainedSenderNotice(message, senderPid)
    const revoked = !consumingReceipt && senderRevoked(result, filesystemRevoked)
    const stopping = this.commandMessageStopped(message)
    if ((!sender && !retainedNotice) || this.host.suspended() || revoked || stopping) {
      this.rejectMessage(message, senderPid)
      return
    }
    if (caller && sender?.generation !== caller.generation) {
      this.rejectMessage(message, senderPid)
      return
    }
    return { transport: sender, result, caller }
  }

  private retainedSenderNotice(message: WorkerProcessMessage, senderPid: number): boolean {
    // A notice can outlive its sender's row. The adopted directory and captured PID
    // authenticate the notice even if another process now occupies the sender's old slot.
    if (
      message.operation !== ProcOperation.REAP_JOB &&
      message.operation !== ProcOperation.REAP_PROCESS
    )
      return false
    const directory = workerProcessDirectoryId(message.transport)
    if (!this.host.keepsDirectory(directory)) return false
    return message.transport.pid === senderPid
  }
  private commandMessageStopped(message: WorkerProcessMessage): boolean {
    if (
      message.operation !== ProcOperation.EXEC &&
      message.operation !== ProcOperation.FORK_EXEC_RESOLVE
    )
      return false
    try {
      return this.commands.admissionClosed(message.transport)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
      return false
    }
  }
  async accessMessage(
    message: Extract<WorkerProcessMessage, { operation: typeof ProcOperation.EXEC_ACCESS }>,
    senderPid: number,
    sender: WorkerProcessTransport | undefined,
    result: ProcessExit | null,
  ): Promise<void> {
    if (
      !sender ||
      result ||
      sender.generation !== message.transport.generation ||
      workerProcessState(message.transport).pid !== senderPid ||
      workerProcessDirectoryId(sender) !== workerProcessDirectoryId(message.transport)
    ) {
      this.rejectMessage(message, senderPid)
      return
    }
    await this.host.accessFor(senderPid).handle(message, sender)
  }
  rejectRuntimeMessage(message: WorkerProcessMessage, senderPid?: number): void {
    this.rejectMessage(message, senderPid)
  }
  traceProcess(
    identity: Pick<ProcessAdmissionEvent, "pid" | "parentPid" | "job">,
    stage: ProcessAdmissionEvent["stage"],
    reason?: ProcessAdmissionEvent["reason"],
  ): void {
    if (!this.options.onProcessAdmission) return
    const transport = this.transport.getIdentity(identity.pid)
    reportProcessAdmission(
      this.options.onProcessAdmission,
      identity,
      stage,
      reason,
      transport ? workerProcessDirectoryId(transport) : undefined,
    )
  }
  private rejectMessage(message: WorkerProcessMessage, senderPid: number | undefined): void {
    if (message.operation === ProcOperation.EXEC) {
      void this.transport
        .rejectExec(message, new ProcessError(ProcessErrno.SRCH, "exec sender is unavailable"))
        .catch((error) => this.host.report(error))
      return
    }
    if (message.operation === ProcOperation.EXEC_ACCESS) {
      rejectExecAccess(message)
      return
    }
    if (message.operation === ProcOperation.FORK_EXEC_RESOLVE) {
      rejectForkExecResolve(message)
      return
    }
    if (message.operation === ProcOperation.REAP_JOB) {
      if (!this.host.suspended() && senderPid !== undefined)
        void this.transport.handle(message, senderPid).catch((error) => this.host.report(error))
      return
    }
  }
}
