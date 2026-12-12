import { filesystemIdentity } from "./descriptor-transport.js"
import {
  CommandStdioError,
  type ProcessQuery,
  type CommandProcessRow,
  type DelegatedSignals,
} from "../../proc/command.js"
import { readOutcome } from "../../proc/outcome.js"
import type { ProcessRecord } from "../../proc/table.js"
import {
  checkedSignal,
  ProcessErrno,
  ProcessError,
  type CommandProcessContext,
  type ProcessHandle,
} from "../../proc/types.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import { packageIdentity } from "../../programs/catalog.js"
import type { BrowserProcessBrokerOptions, ProcessController } from "./contracts.js"

interface SignalPolicy {
  readonly controller: ProcessController
  readonly packages: ReadonlySet<object>
}

export function captureSignalPolicy(controller: ProcessController): SignalPolicy | undefined {
  const packages = controller.signalDelegation?.packages
  return packages
    ? { controller, packages: new Set(packages.map((pkg) => packageIdentity(pkg))) }
    : undefined
}

interface CommandLaunchHost {
  suspended(): boolean
  faulted(): boolean
  transportFor(pid: number): WorkerProcessTransport | undefined
  controllerFor(pid: number): ProcessController | undefined
  signal(pid: number, signal: number, target: ProcessRecord): Promise<boolean>
}

export class CommandLaunch {
  readonly #policies = new Map<number, SignalPolicy>()

  constructor(
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      "launchCommand" | "table" | "filesystem"
    >,
    private readonly host: CommandLaunchHost,
  ) {}

  register(pid: number, policy: SignalPolicy): void {
    this.#policies.set(pid, policy)
  }

  remove(pid: number): void {
    this.#policies.delete(pid)
  }

  clear(): void {
    this.#policies.clear()
  }

  launch(context: CommandProcessContext): ProcessHandle | Promise<ProcessHandle> {
    const launch = this.options.launchCommand
    if (!launch) throw new ProcessError(45, "Host commands are unavailable")
    const record = this.options.table.require(context.pid)
    const rootPid = record.rootPid
    if (rootPid === undefined) throw new ProcessError(ProcessErrno.SRCH, "Command root is missing")
    const root = this.options.table.require(rootPid)
    const processes: ProcessQuery = Object.freeze({
      snapshot: () => {
        if (
          this.host.suspended() ||
          record.revoked ||
          root.revoked ||
          this.options.table.get(rootPid) !== root ||
          readOutcome(root.outcome) ||
          readOutcome(record.outcome) ||
          context.command.definition.admission?.aborted ||
          this.options.table.get(record.pid) !== record
        )
          throw new CommandStdioError("CANCELED")
        const rows: CommandProcessRow[] = []
        for (const row of this.options.table.values()) {
          if (
            row.rootPid !== rootPid ||
            !row.image.request ||
            row.revoked ||
            row.state === "exited" ||
            readOutcome(row.outcome)
          )
            continue
          rows.push({
            pid: row.pid,
            parentPid: row.parentPid,
            executable: row.image.request.executable,
            argv: row.image.request.argv.slice(),
            state: row.state,
          })
        }
        rows.sort((left, right) => left.pid - right.pid)
        return rows
      },
    })
    const transport = this.host.transportFor(context.pid)
    const identity = transport
      ? filesystemIdentity(transport)
      : this.host.controllerFor(context.pid)?.filesystem
    if (identity) context.registerRevocation(() => this.options.filesystem.revoke(identity))
    const connectFilesystem = identity
      ? () => {
          if (this.host.suspended() || record.revoked || readOutcome(record.outcome))
            throw new CommandStdioError("CANCELED")
          return this.options.filesystem.connect(identity)
        }
      : undefined
    return launch(context, {
      processes,
      signals: this.commandSignals(context, record, rootPid),
      connectFilesystem,
      ...(this.options.filesystem.onOwnerLost
        ? { onOwnerLost: (listener: () => void) => this.options.filesystem.onOwnerLost!(listener) }
        : {}),
    })
  }

  private commandSignals(
    context: CommandProcessContext,
    holder: ProcessRecord,
    rootPid: number,
  ): DelegatedSignals | null {
    const definition = context.command.definition
    const policy = this.#policies.get(rootPid)
    const anchor = this.options.table.get(rootPid)
    if (
      definition.signals !== "delegated" ||
      !definition.owner ||
      !policy ||
      !anchor ||
      !policy.packages.has(definition.owner)
    )
      return null
    const table = this.options.table
    const live = () => {
      if (this.host.suspended() || this.host.faulted()) return false
      if (holder.revoked || anchor.revoked || definition.admission?.aborted) return false
      if (table.get(holder.pid) !== holder || table.get(anchor.pid) !== anchor) return false
      if (this.#policies.get(anchor.pid) !== policy) return false
      if (this.host.controllerFor(anchor.pid) !== policy.controller) return false
      return !readOutcome(holder.outcome) && !readOutcome(anchor.outcome)
    }
    return Object.freeze({
      send: async (pid: number, signal: number) => {
        const sig = checkedSignal(signal)
        if (!live()) return "revoked"
        const target = this.options.table.get(pid)
        if (!target || target.revoked || readOutcome(target.outcome)) return "missing"
        if (target.rootPid !== anchor.pid || target === anchor) return "denied"
        let delivered: boolean
        try {
          delivered = await this.host.signal(pid, sig, target)
        } catch (error) {
          if (!live()) return "revoked"
          if (error instanceof ProcessError && error.errno === ProcessErrno.SRCH) return "missing"
          throw error
        }
        if (!delivered) return live() ? "missing" : "revoked"
        return "sent"
      },
    })
  }
}
