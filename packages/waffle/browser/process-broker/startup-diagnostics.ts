import type { ProcessController } from "./contracts.js"
import type { SenderAdmission } from "./sender-admission.js"
import type { ProcessTable } from "../../proc/table.js"

/** Routes a launched image's start failure to the host and to its controller. */
export class StartupDiagnostics {
  readonly #replacementReports = new WeakSet<object>()

  constructor(
    private readonly table: ProcessTable,
    private readonly admission: SenderAdmission,
    private readonly host: {
      controllerFor(pid: number): ProcessController | undefined
      report(error: unknown): void
    },
  ) {}

  startFailed(pid: number, error: unknown, active: () => boolean): void | Promise<void> {
    const record = this.table.get(pid)
    if (record?.state === "starting")
      this.admission.traceProcess(record, "rejected", "start-failed")
    // Every launched image is an owner-admitted child whose parent consumes START_FAILED: the
    // full diagnostic stays on the host, never on the child's inherited fd 2.
    this.host.report(error)
    return this.host.controllerFor(pid)?.startFailed?.(error, active)
  }
  replacementFailed(pid: number, error: unknown): void {
    const image = this.table.get(pid)?.image
    if (image && this.#replacementReports.has(image)) return
    if (image) this.#replacementReports.add(image)
    this.host.report(error)
  }
}
