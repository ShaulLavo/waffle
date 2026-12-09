import { ProcessErrno, ProcessError } from "../../proc/types.js";
import type { WorkerProcessBroker } from "../../proc/worker-broker.js";
import { drainDiagnostic } from "../diagnostic.js";
import type { BrowserProcessBrokerOptions, ProcessController } from "./contracts.js";
import type { ProcessImages } from "./process-images.js";
import type { SenderAdmission } from "./sender-admission.js";
import { NodeKinds } from "../../core/node-kinds.js";

/** Tracks only runtime-owned, cancellable startup diagnostics. */
export class StartupDiagnostics {
  readonly #drains = new Set<Promise<void>>();
  readonly #replacementReports = new WeakSet<object>();

  constructor(
    private readonly options: Pick<BrowserProcessBrokerOptions, "table">,
    private readonly admission: SenderAdmission,
    private readonly transport: WorkerProcessBroker,
    private readonly images: ProcessImages,
    private readonly host: {
      suspended(): boolean;
      controllerFor(pid: number): ProcessController | undefined;
      report(error: unknown): void;
    },
  ) {}

  drains(): Iterable<Promise<void>> {
    return this.#drains;
  }

  startFailed(pid: number, error: unknown, active: () => boolean): void | Promise<void> {
    const record = this.options.table.get(pid);
    if (record?.state === "starting")
      this.admission.traceProcess(record, "rejected", "start-failed");
    // Host spawns can also have a bookkeeping parent. Only an admitted runtime_proc child
    // has a parent consuming START_FAILED; keep its full diagnostic on the host, not fd 2.
    const runtimeChild =
      record !== undefined && record.parentPid !== 0 && this.transport.get(pid) !== undefined;
    if (runtimeChild) this.host.report(error);
    const controller = this.host.controllerFor(pid);
    if (controller?.startFailed) return controller.startFailed(error, active);
    if (runtimeChild) return;
    const stderr = this.images.diagnosticStderr(pid) ?? record?.image.descriptors.get(2)?.resource;
    if (stderr?.kind !== NodeKinds.PIPE && stderr?.kind !== NodeKinds.TERMINAL) return;
    const bytes = new TextEncoder().encode(`runtime: process start failed: ${String(error)}\n`);
    const write = stderr.tryWrite;
    if (!write)
      throw new ProcessError(
        ProcessErrno.NOTSUP,
        "startup diagnostic requires immediate stderr writes",
      );
    const pending = drainDiagnostic(
      bytes,
      (bytes) => write.call(stderr, [bytes]),
      () => active() && !this.host.suspended(),
    );
    if (pending) {
      // Await only our cancellable drains during broker teardown, never an arbitrary adapter
      // promise. The supervisor explicitly retires custom sink ownership on disposal.
      this.#drains.add(pending);
      void pending.finally(() => this.#drains.delete(pending)).catch(() => {});
    }
    return pending;
  }
  replacementFailed(pid: number, error: unknown): void {
    const image = this.options.table.get(pid)?.image;
    if (image && this.#replacementReports.has(image)) return;
    if (image) this.#replacementReports.add(image);
    this.host.report(error);
  }
}
