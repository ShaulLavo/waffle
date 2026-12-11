import { lifetimeLocks } from "../../../core/lifetime.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type WorkerLifetimeReply,
} from "../../../core/worker-exit-lock.js"
import { THREAD_PRELOAD, type ThreadPreload } from "../../worker/preload.js"
import { createModuleWorker, type WorkerSource } from "../../worker/source.js"
import { WorkerExitObserver } from "../worker-image.js"

interface Spare {
  readonly source: WorkerSource
  readonly worker: Worker
  readonly exit: WorkerExitObserver
}

/**
 * A runtime has one Preview 1 entry. Only secondary images share its unused Worker.
 * The observer follows the Worker into an image or proves the spare's own stop.
 */
export class ThreadWorkerPool {
  #spare?: Spare
  #users = 0
  #disposed = false
  readonly #stops = new Set<Promise<void>>()

  constructor(private readonly report: (error: unknown) => void) {}

  isIdle(worker: object): boolean {
    return this.#spare?.worker === worker
  }

  /** Each process epoch joins once, regardless of how many threads it creates. */
  join(): () => Promise<void> {
    this.#users++
    let stop: Promise<void> | undefined
    return () => (stop ??= this.#leave())
  }

  async #leave(): Promise<void> {
    if (--this.#users !== 0) return
    this.discard()
    await this.settled()
  }

  take(source: WorkerSource): Spare | undefined {
    const spare = this.#spare
    if (!spare || spare.source !== source) return undefined
    this.#spare = undefined
    spare.worker.onerror = null
    spare.worker.onmessage = null
    return spare
  }

  /** The real launch has already posted. Speculation cannot refuse that launch. */
  fill(source: WorkerSource): void {
    if (this.#spare || this.#disposed || !this.#users) return
    const locks = bunWorkers ? undefined : lifetimeLocks()
    if (!bunWorkers && !locks) return
    try {
      const worker = createModuleWorker(source)
      const exit = new WorkerExitObserver()
      this.#spare = { source, worker, exit }
      exit.watchClose(worker)
      worker.onerror = (event) => {
        event.preventDefault()
        if (this.isIdle(worker)) this.discard()
      }
      worker.onmessage = ({ data }: MessageEvent<WorkerLifetimeReply>) => {
        if (!this.isIdle(worker)) return
        if (data?.type === WorkerLifetimeType.REPORT && data.client) exit.identify(data)
        else this.discard()
      }
      const message: ThreadPreload = {
        type: THREAD_PRELOAD,
        ...(locks ? { lifetime: exit.armLifetime(locks) } : {}),
      }
      worker.postMessage(message)
    } catch {
      this.discard()
    }
  }

  discard(): boolean {
    const spare = this.#spare
    if (!spare) return false
    this.#spare = undefined
    const stop = stopSpare(spare)
    this.#stops.add(stop)
    void stop.then(() => this.#stops.delete(stop), this.report)
    return true
  }

  dispose(): void {
    this.#disposed = true
    this.discard()
  }

  async settled(): Promise<void> {
    await Promise.all(this.#stops)
  }
}

async function stopSpare({ worker, exit }: Spare): Promise<void> {
  worker.onmessage = null
  worker.onerror = null
  const proof = Promise.withResolvers<boolean>()
  exit.whenExited(proof.resolve)
  const stopped = worker.terminate()
  exit.expectIdleExit(stopped)
  await stopped
  if (!(await proof.promise)) throw new Error("unused thread Worker exit is unproven")
}
