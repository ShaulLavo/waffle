import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { swapGlobalWorker } from "./helpers/global-worker.js"

/** What an image Worker posts once its guest can no longer run. */
const GUEST_FINISHED: ReadonlySet<unknown> = new Set([
  WorkerMessageType.EXIT,
  WorkerMessageType.ERROR,
  WorkerMessageType.CLEANUP_ERROR,
  WorkerMessageType.THREAD_RETURNED,
])

/** The guest Worker bootstrap is the request, or the request with its operation ports. */
function bootstrapRequest(message: unknown): Partial<RuntimeWorkerRequest> | undefined {
  const request = Array.isArray(message) ? message[0] : message
  if (!request || typeof request !== "object") return undefined
  return request
}

/**
 * Watches the Workers a page creates while a threaded program runs: which carry the process's
 * shared memory, which are thread images and with what tid, which thread images started and
 * returned, and which the runtime stopped. It reads only what crosses `postMessage`.
 */
export class ThreadImageWorkers {
  readonly created: Worker[] = []
  readonly stopped = new Set<Worker>()
  /** Every Worker that carries the process's shared memory: its main and thread images. */
  readonly images = new Set<Worker>()
  /** Image Workers whose guest reported its end instead of being stopped mid-run. */
  readonly finished = new Set<Worker>()
  readonly tids = new Map<Worker, number>()
  /** Bootstrap post to lifetime reply on the page clock. Only browsers arm these locks. */
  readonly lifetimeReportMs: number[] = []
  readonly #postedAt = new Map<Worker, number>()
  readonly started = new Set<number>()
  readonly returned = new Set<number>()
  /** Every native memory an image Worker received; a process maps exactly one. */
  readonly memories = new Set<WebAssembly.Memory>()
  /** Each image's park lane, which holds its job-stop acknowledgement. */
  readonly parkLanes = new Map<Worker, SharedArrayBuffer>()
  /** Each thread image's bootstrap claim word, by tid, as its filesystem lane carries it. */
  readonly claims = new Map<number, SharedArrayBuffer>()
  /** An unchanged claim word still names a bootstrap neither accepted nor retired. */
  readonly #unclaimed = new Map<SharedArrayBuffer, number>()

  get pendingBootstrap(): boolean {
    for (const [claim, initial] of this.#unclaimed)
      if (Atomics.load(new Int32Array(claim), 0) === initial) return true
    return false
  }

  /** Worker constructions to refuse once a process image's bootstrap was posted (a fault seam). */
  refusedConstructions = 0
  /** Thread image bootstrap posts to refuse (a fault seam). */
  refusedThreadPosts = 0
  /** Each new process memory, before the page posts the first image that maps it. */
  onMemory?: (memory: WebAssembly.Memory) => void
  /** Called when the page posts a thread image's bootstrap, before its guest runs. */
  onThreadBootstrap: ((tid: number) => void) | undefined

  /** A test can hold one page message at the boundary, then forward it unchanged. */
  intercept?: (message: unknown, send: () => void) => void

  /** Interpose a message queue on a thread's attachment port. */
  interceptAttachments?: (port: MessagePort) => MessagePort

  /** Replace `globalThis.Worker` with an observed one; the result restores it. */
  install(): () => void {
    const NativeWorker = globalThis.Worker
    const interceptPost = this.intercept
    const created = (worker: Worker) => this.created.push(worker)
    const refuse = () => {
      if (this.images.size === 0 || this.refusedConstructions === 0) return
      this.refusedConstructions--
      throw new Error("Worker construction refused")
    }
    const received = (worker: Worker, data: unknown) => this.#received(worker, data)
    const refusePost = (message: unknown) => {
      if (bootstrapRequest(message)?.threadEntry === undefined || this.refusedThreadPosts === 0)
        return
      this.refusedThreadPosts--
      throw new Error("Worker post refused")
    }
    const posted = (worker: Worker, message: unknown) => this.#posted(worker, message)
    const intercept = (message: unknown, transfer: Transferable[]) => {
      if (!this.interceptAttachments) return transfer
      const request = bootstrapRequest(message)
      const owner = request?.processOwner
      if (!request?.threadEntry || !owner) return transfer
      const attachments = this.interceptAttachments(owner.attachments)
      request.processOwner = { ...owner, attachments }
      return transfer.map((port) => (port === owner.attachments ? attachments : port))
    }
    const afterPost = (worker: Worker) => {
      const tid = this.tids.get(worker)
      if (tid !== undefined) this.onThreadBootstrap?.(tid)
    }
    const stopped = (worker: Worker) => this.stopped.add(worker)
    return swapGlobalWorker(
      class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          refuse()
          super(url, options)
          created(this)
          this.addEventListener("message", ({ data }: MessageEvent) => received(this, data))
        }
        override postMessage(
          message: unknown,
          transfer?: Transferable[] | StructuredSerializeOptions,
        ): void {
          refusePost(message)
          posted(this, message)
          if (interceptPost) return interceptPost(message, () => this.#send(message, transfer))
          this.#send(message, transfer)
        }
        #send(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions): void {
          if (Array.isArray(transfer)) super.postMessage(message, intercept(message, transfer))
          else super.postMessage(message, transfer)
          afterPost(this)
        }
        override terminate(): void {
          stopped(this)
          super.terminate()
        }
      },
    )
  }

  /** The process's one shared memory, once an image Worker received it. */
  get memory(): WebAssembly.Memory {
    const [memory] = this.memories
    if (!memory || this.memories.size !== 1)
      throw new Error(`expected one process memory, saw ${this.memories.size}`)
    return memory
  }

  word(address: number): number {
    return Atomics.load(this.#words(), address / Int32Array.BYTES_PER_ELEMENT)
  }

  /** Store `value` at `address` and wake every waiter on it. */
  signal(address: number, value = 1): void {
    const words = this.#words()
    Atomics.store(words, address / Int32Array.BYTES_PER_ELEMENT, value)
    Atomics.notify(words, address / Int32Array.BYTES_PER_ELEMENT)
  }

  /** Wake one waiter on a 32-bit word; the count says whether one was parked there. */
  wake32(address: number): number {
    return Atomics.notify(this.#words(), address / Int32Array.BYTES_PER_ELEMENT, 1)
  }

  /** Wake one waiter on a 64-bit word. */
  wake64(address: number): number {
    const words = new BigInt64Array(this.memory.buffer)
    return Atomics.notify(words, address / BigInt64Array.BYTES_PER_ELEMENT, 1)
  }

  /** Whether the thread image with `tid` returned and its Worker was stopped. */
  retired(tid: number): boolean {
    if (!this.returned.has(tid)) return false
    return Array.from(this.tids).some(
      ([worker, owned]) => owned === tid && this.stopped.has(worker),
    )
  }

  get threadImages(): number {
    return this.tids.size
  }

  #words(): Int32Array {
    return new Int32Array(this.memory.buffer)
  }

  #posted(worker: Worker, message: unknown): void {
    const request = bootstrapRequest(message)
    if (!(request?.sharedMemory instanceof WebAssembly.Memory)) return
    if (!this.memories.has(request.sharedMemory)) this.onMemory?.(request.sharedMemory)
    this.memories.add(request.sharedMemory)
    this.images.add(worker)
    if (request.parkLane) this.parkLanes.set(worker, request.parkLane)
    const tid = request.threadEntry?.tid
    if (tid === undefined) return
    this.tids.set(worker, tid)
    this.#postedAt.set(worker, performance.now())
    const claim = request.filesystem?.bootstrapClaim
    if (!claim) return
    this.claims.set(tid, claim)
    this.#unclaimed.set(claim, Atomics.load(new Int32Array(claim), 0))
  }

  #received(worker: Worker, data: unknown): void {
    if (!data || typeof data !== "object" || !("type" in data)) return
    if (this.images.has(worker) && GUEST_FINISHED.has(data.type)) this.finished.add(worker)
    const tid = this.tids.get(worker)
    if (tid === undefined) return
    const posted = this.#postedAt.get(worker)
    if (data.type === WorkerLifetimeType.REPORT && posted !== undefined) {
      this.lifetimeReportMs.push(performance.now() - posted)
      this.#postedAt.delete(worker)
    }
    if (data.type === WorkerMessageType.THREAD_STARTED) this.started.add(tid)
    if (data.type === WorkerMessageType.THREAD_RETURNED) this.returned.add(tid)
  }
}
