import {
  VfsKernelWorkerHost,
  type KernelWorkerHostOptions,
} from "../../vfs/worker/kernel-worker.js";
import type { AuthorityRequest } from "../../vfs/transport/authority-lane.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";
import type { SpawnHost } from "../../vfs/worker/spawn-host.js";

type KernelWorkerBody = KernelWorkerRequest extends infer Request
  ? Request extends KernelWorkerRequest
    ? Omit<Request, "id">
    : never
  : never;

export interface KernelWorkerFakeOptions {
  /** Regular files created, empty, before the page sees the kernel ready. */
  readonly seed?: readonly string[];
  /** Called once per constructed Worker, before it can receive a message. */
  readonly onStart?: () => void;
  /**
   * Called on every `terminate()`, before the kernel stops. A throw propagates to the terminating
   * owner and leaves the kernel running.
   */
  readonly onStop?: () => void;
  /** Strategies for the kernel host each Worker runs. */
  readonly host?: KernelWorkerHostOptions;
}

export interface KernelWorkerFake {
  /** The real kernel host. Tests use it for owner-only setup the page API does not offer. */
  readonly kernel: VfsKernelWorkerHost;
  request(body: KernelWorkerBody): Promise<unknown>;
  /** Posts one kernel message to the page. Tests replace it to drop or follow replies. */
  deliver(data: unknown): void;
}

/**
 * Give this realm the `location` of the filesystem Worker script, as a kernel Worker has: the
 * kernel starts its own OPFS I/O Worker from that URL with `#opfs-io`. Returns the restore.
 */
export function useKernelWorkerLocation(): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: new URL("../../browser/fs-worker.ts", import.meta.url).href },
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  };
}

/**
 * A `Worker` stand-in that runs the real VFS kernel worker host in this realm. Page calls stay
 * asynchronous, so the page facade, lanes it attaches and async guest calls behave as with a
 * dedicated kernel Worker. Synchronous guest calls would block this realm and are not supported.
 */
export function kernelWorkerClass(options: KernelWorkerFakeOptions = {}) {
  let nextSetupId = -1;
  return class KernelWorker implements KernelWorkerFake {
    #onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    readonly kernel = new VfsKernelWorkerHost((event) => this.deliver(event), options.host);

    constructor() {
      options.onStart?.();
    }

    /** The page's message handler. An accessor, so a subclass can wrap what the page assigns. */
    get onmessage(): ((event: MessageEvent) => void) | null {
      return this.#onmessage;
    }

    set onmessage(handler: ((event: MessageEvent) => void) | null) {
      this.#onmessage = handler;
    }

    addEventListener(): void {}
    removeEventListener(): void {}

    postMessage(message: KernelWorkerRequest): void {
      void this.serve(message);
    }

    terminate(): void {
      // A throwing stop leaves the kernel running, as a Worker whose terminate threw.
      options.onStop?.();
      void this.kernel.dispose().catch(() => {});
    }

    async request(body: KernelWorkerBody): Promise<unknown> {
      const request = { ...body, id: nextSetupId-- } as KernelWorkerRequest;
      const { response } = await this.kernel.handleRequest(request);
      if (!response.ok) throw new Error(response.message);
      return response.result;
    }

    private async serve(message: KernelWorkerRequest): Promise<void> {
      const { response } = await this.kernel.handleRequest(message);
      if (message.type === "init" && response.ok) await this.seed();
      this.deliver(response);
    }

    private async seed(): Promise<void> {
      for (const path of options.seed ?? [])
        await this.request({ type: "writeFile", path, bytes: new Uint8Array(), mode: 0o755 });
    }

    deliver(data: unknown): void {
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data })));
    }
  };
}

/** Hooks run before every request the kernel host serves. */
export interface KernelRequestHooks {
  /**
   * Runs first, in arrival order; a returned promise holds the request. It sees the page's
   * requests and the process owner's clones and exits on its authority lane.
   */
  onRequest?: (req: KernelWorkerRequest | AuthorityRequest) => void | Promise<void>;
}

/** Route every request `kernel` serves through the returned hooks first. */
export function hookKernelRequests(kernel: VfsKernelWorkerHost): KernelRequestHooks {
  const hooks: KernelRequestHooks = {};
  const handle = kernel.handleRequest.bind(kernel);
  // Forward every argument: the page's port replies through `deliver`.
  kernel.handleRequest = async (req, deliver) => {
    await hooks.onRequest?.(req);
    return handle(req, deliver);
  };
  const spawns = Reflect.get(kernel, "spawns") as SpawnHost;
  const serve = spawns.handle.bind(spawns);
  // An authority lane's requests reach the spawn host without a page request.
  spawns.handle = async (req, tag) => {
    if (tag !== 0 && (req.type === "spawnFds" || req.type === "exitProcess"))
      await hooks.onRequest?.(req);
    return serve(req, tag);
  };
  return hooks;
}
