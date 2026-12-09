import { LifetimeAnchors, lifetimeLocks } from "../../core/lifetime.js";
import { objectFreeze } from "../../proc/intrinsics/core.js";
import {
  bunWorkers,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js";
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";

/** Whether the host worker's exit was observed, could not be proven, or is still undecided. */
const ExitOutcome = objectFreeze({
  PENDING: "pending",
  EXITED: "exited",
  UNPROVABLE: "unprovable",
});
type ExitOutcome = (typeof ExitOutcome)[keyof typeof ExitOutcome];

/** The page's OPFS I/O Worker and the channels handed to the kernel. */
export interface PageOpfsIo {
  readonly mount: { readonly opfsPort: MessagePort; readonly opfsControl: MessagePort };
  /**
   * Request termination; throws synchronously if `terminate()` throws so disposal can retry.
   * Resolves once exit is proven (or returns synchronously when already exited or never attached).
   * Pass `notifyKernel = false` when no kernel Worker owns `mount.opfsControl` so its peer closes
   * immediately.
   */
  stop(notifyKernel?: boolean): void | Promise<void>;
  /**
   * Settles once a stop the kernel asked for threw. The kernel then answers nothing more until
   * the page confirms a retry.
   */
  readonly retireFailed: Promise<void>;
}

/**
 * Page-owned OPFS I/O Worker with exit proof: `"retired"` is sent to the kernel only once the
 * Worker has actually exited (anchors in browsers, trusted `close` in Bun) or when it never
 * received its I/O port and therefore holds no workspace handles.
 */
class PageOpfsWorker implements PageOpfsIo {
  readonly mount: { readonly opfsPort: MessagePort; readonly opfsControl: MessagePort };
  readonly retireFailed: Promise<void>;
  private readonly io = new MessageChannelConstructor();
  private readonly control = new MessageChannelConstructor();
  private readonly retireFailedSignal = Promise.withResolvers<void>();
  private readonly target: Worker;
  private worker: Worker | undefined;
  private portAttached = false;
  private lifetimeLost = false;
  private stopRequested = false;
  private retiredSent = false;
  private watchingClose = false;
  private exitOutcome: ExitOutcome = ExitOutcome.PENDING;
  private exitWait: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  private exitWatch: { readonly lifetime: LifetimeAnchors; ready: boolean } | undefined;

  constructor(
    worker: Worker,
    private readonly explicitLocks?: LockManager,
  ) {
    this.target = worker;
    this.worker = worker;
    this.retireFailed = this.retireFailedSignal.promise;
    this.mount = { opfsPort: this.io.port1, opfsControl: this.control.port2 };
    this.control.port1.onmessage = this.onControlMessage;
    worker.addEventListener("error", this.reportLoss);
    worker.addEventListener("messageerror", this.reportLoss);
    this.armWorker(worker);
  }

  readonly stop = (notifyKernel = true): void | Promise<void> => {
    if (!notifyKernel && !this.retiredSent) {
      this.retiredSent = true;
      this.control.port1.close();
    }
    const retiring = this.worker;
    if (retiring) this.requestStop(retiring);
    if (this.exitOutcome === ExitOutcome.EXITED) return;
    if (!this.exitWait) {
      this.exitWait = Promise.withResolvers<void>();
      void this.exitWait.promise.catch(() => {});
      if (this.exitOutcome === ExitOutcome.UNPROVABLE)
        this.exitWait.reject(new Error("OPFS I/O Worker exit is unproven"));
    }
    return this.exitWait.promise;
  };

  private requestStop(retiring: Worker): void {
    // Marked before `terminate()` so a synchronous `close` handler does not report a spurious loss
    // or re-enter `stop()`. Reverted if `terminate()` throws so disposal can retry.
    this.stopRequested = true;
    let stopped: unknown;
    try {
      stopped = retiring.terminate();
    } catch (error) {
      this.stopRequested = false;
      throw error;
    }
    this.worker = undefined;
    retiring.removeEventListener("error", this.reportLoss);
    retiring.removeEventListener("messageerror", this.reportLoss);
    retiring.removeEventListener("message", this.onLifetimeReply);
    if (!this.portAttached) {
      // The Worker never received `attach-port`, so it holds no workspace handles.
      this.io.port2.close();
      this.retireUnattached();
      return;
    }
    if (this.exitOutcome === ExitOutcome.EXITED) {
      this.confirmRetired();
      return;
    }
    if (this.watchingClose) return;
    if (this.exitWatch?.ready) {
      this.exitWatch.lifetime.expectExit(stopped);
      return;
    }
    this.markUnprovable();
  }

  private armWorker(worker: Worker): void {
    const locks = this.explicitLocks ?? (bunWorkers ? undefined : lifetimeLocks());
    if (!locks && bunWorkers) {
      if (typeof worker.addEventListener === "function") {
        this.watchingClose = true;
        worker.addEventListener("close", this.onClose);
      }
      this.attachPortOrAbort(worker);
      return;
    }
    if (!locks) {
      this.attachPortOrAbort(worker);
      return;
    }
    const lifetime = new LifetimeAnchors(locks, "waffle-opfs-io");
    this.exitWatch = { lifetime, ready: false };
    worker.addEventListener("message", this.onLifetimeReply);
    try {
      worker.postMessage({
        type: WorkerLifetimeType.HOLD,
        arm: lifetime.arm,
      } satisfies HoldWorkerLifetime);
    } catch (error) {
      this.abortStartup(worker);
      throw error;
    }
  }

  private attachPortOrAbort(worker: Worker): void {
    try {
      this.attachPort(worker);
    } catch (error) {
      this.abortStartup(worker);
      throw error;
    }
  }

  private abortStartup(worker: Worker): void {
    this.worker = undefined;
    this.releaseWatch();
    worker.removeEventListener("error", this.reportLoss);
    worker.removeEventListener("messageerror", this.reportLoss);
    worker.removeEventListener("message", this.onLifetimeReply);
    if (this.watchingClose) worker.removeEventListener("close", this.onClose);
    this.io.port1.close();
    this.io.port2.close();
    this.control.port1.close();
    this.control.port2.close();
    worker.terminate();
  }

  private attachPort(worker: Worker): void {
    if (this.portAttached || this.worker !== worker) return;
    worker.postMessage({ type: "attach-port", port: this.io.port2 }, [this.io.port2]);
    this.portAttached = true;
  }

  private readonly onControlMessage = (event: MessageEvent<string>): void => {
    if (event.data !== "retire") return;
    try {
      void this.stop()?.catch(() => {});
    } catch {
      this.retireFailedSignal.resolve();
    }
  };

  private readonly onClose = (event: Event): void => {
    if (!event.isTrusted) return;
    this.target.removeEventListener("close", this.onClose);
    this.markExited();
    if (!this.stopRequested) this.reportLoss();
  };

  private readonly onLifetimeReply = (event: MessageEvent<WorkerLifetimeReply>): void => {
    const data = event.data;
    const watch = this.exitWatch;
    if (
      !data ||
      data.type !== WorkerLifetimeType.REPORT ||
      !watch ||
      watch.lifetime.arm.exit !== data.name
    )
      return;
    if (watch.ready) return;
    if (!data.client) {
      this.lifetimeLost = true;
      this.reportLoss();
      return;
    }
    watch.ready = true;
    watch.lifetime.identify(data.client);
    watch.lifetime.awaitExit(
      () => {
        this.markExited();
        if (!this.stopRequested) this.reportLoss();
      },
      () => {
        this.lifetimeLost = true;
        if (this.portAttached) this.markUnprovable();
        else this.releaseWatch();
        if (!this.stopRequested) this.reportLoss();
      },
      false,
    );
    if (!this.worker || this.lifetimeLost || this.exitOutcome !== ExitOutcome.PENDING) return;
    try {
      this.attachPort(this.worker);
    } catch {
      this.reportLoss();
    }
  };

  private readonly reportLoss = (): void => {
    if (!this.worker) return;
    this.control.port1.postMessage("lost");
    try {
      void this.stop()?.catch(() => {});
    } catch {
      // Retried, and reported, by disposal.
    }
  };

  private confirmRetired(): void {
    if (this.retiredSent) return;
    this.retiredSent = true;
    // The kernel keeps a workspace lock past an unanswered close until this confirms the stop.
    this.control.port1.postMessage("retired");
    this.control.port1.close();
  }

  private retireUnattached(): void {
    this.releaseWatch();
    this.exitOutcome = ExitOutcome.EXITED;
    this.confirmRetired();
    this.exitWait?.resolve();
  }

  private releaseWatch(): void {
    this.exitWatch?.lifetime.release();
    this.exitWatch = undefined;
  }

  private markExited(): void {
    if (this.exitOutcome !== ExitOutcome.PENDING) return;
    this.exitOutcome = ExitOutcome.EXITED;
    this.releaseWatch();
    if (this.stopRequested) this.confirmRetired();
    this.exitWait?.resolve();
  }

  private markUnprovable(): void {
    if (this.exitOutcome !== ExitOutcome.PENDING) return;
    this.exitOutcome = ExitOutcome.UNPROVABLE;
    this.releaseWatch();
    this.exitWait?.reject(new Error("OPFS I/O Worker exit is unproven"));
  }
}

export function createPageOpfsIo(worker: Worker, locks?: LockManager): PageOpfsIo {
  return new PageOpfsWorker(worker, locks);
}
