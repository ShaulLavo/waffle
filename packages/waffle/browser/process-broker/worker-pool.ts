import { createModuleWorker, type WorkerSource } from "../worker/source.js";

/** Each take transfers a fresh, single-use worker to its caller. */
export class ReadyWorkerPool {
  private disposed = false;

  isIdle(_worker: object): boolean {
    return false;
  }

  take(source: WorkerSource): Worker {
    if (this.disposed) throw new Error("Worker pool is disposed");
    return createModuleWorker(source);
  }

  dispose(): void {
    this.disposed = true;
  }
}
