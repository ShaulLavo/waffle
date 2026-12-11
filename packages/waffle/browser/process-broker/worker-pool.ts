import type { ThreadWorkerPool } from "./threads/worker-pool.js"
import { createModuleWorker, type WorkerSource } from "../worker/source.js"

/** Each take transfers a fresh, single-use worker to its caller. */
export class ReadyWorkerPool {
  private disposed = false

  /** Installed by the first secondary launch. Main images always use take(). */
  threads?: ThreadWorkerPool

  isIdle(worker: object): boolean {
    return this.threads?.isIdle(worker) ?? false
  }

  take(source: WorkerSource): Worker {
    if (this.disposed) throw new Error("Worker pool is disposed")
    try {
      return createModuleWorker(source)
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error
      if (!this.threads?.discard()) throw error
      return createModuleWorker(source)
    }
  }

  dispose(): void {
    this.disposed = true
    this.threads?.dispose()
  }
}
