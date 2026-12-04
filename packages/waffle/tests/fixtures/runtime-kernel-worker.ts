import { VfsKernelWorkerHost } from "../../vfs/worker/kernel-worker.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";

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
}

export interface KernelWorkerFake {
  /** The real kernel host. Tests use it for owner-only setup the page API does not offer. */
  readonly kernel: VfsKernelWorkerHost;
  request(body: KernelWorkerBody): Promise<unknown>;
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
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    readonly kernel = new VfsKernelWorkerHost((event) => this.deliver(event));

    constructor() {
      options.onStart?.();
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
        await this.request({ type: "writeFile", path, bytes: new Uint8Array() });
    }

    private deliver(data: unknown): void {
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data })));
    }
  };
}

/** Hooks run before every request the kernel host serves. */
export interface KernelRequestHooks {
  /** Runs first, in arrival order; a returned promise holds the request. */
  onRequest?: (req: KernelWorkerRequest) => void | Promise<void>;
}

/** Route every request `kernel` serves through the returned hooks first. */
export function hookKernelRequests(kernel: VfsKernelWorkerHost): KernelRequestHooks {
  const hooks: KernelRequestHooks = {};
  const handle = kernel.handleRequest.bind(kernel);
  // Forward every argument: a bound spawn port replies through `deliver`.
  kernel.handleRequest = async (req, port, deliver) => {
    await hooks.onRequest?.(req);
    return handle(req, port, deliver);
  };
  return hooks;
}
