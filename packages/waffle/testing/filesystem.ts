/**
 * An in-process filesystem for consumer unit tests in Bun or Node: no browser, no Worker. It runs
 * the production kernel host and page client over a `MessageChannel` in the calling process, so
 * roots, handles, watches, disposal and errno codes behave as on `runtime.filesystem`. Nothing in
 * the runtime or the kernel Worker imports this module.
 */
import type { SharedFilesystem } from "../browser/shared-fs.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js";
import { VfsKernelWorkerHost, type OpenedDisk } from "../vfs/worker/kernel-worker.js";
import type { KernelWorkerMountConfig, KernelWorkerRequest } from "../vfs/worker/protocol.js";

export interface TestFilesystemOptions {
  /**
   * `"memory"` (the default) mounts tmpfs at `/`, like a runtime with `storage: "memory"`. `"disk"`
   * mounts diskfs over an in-memory disk: the format IndexedDB and OPFS workspaces use, with
   * durable publication receipts and `reconcile`.
   */
  readonly storage?: "memory" | "disk";
  /** Byte budget for `storage: "memory"`, 64 MiB by default. A write past it fails with `ENOSPC`. */
  readonly maxBytes?: number;
}

/** `root`, `sync` and `reconcile` as on `runtime.filesystem`, plus `dispose`. */
export interface TestFilesystem extends Pick<SharedFilesystem, "root" | "sync" | "reconcile"> {
  /**
   * Dispose the kernel as a runtime does: admitted calls finish, every handle it gave out is
   * released, and later calls on any of them fail with `EBADF`. Calling it again returns the same
   * teardown.
   */
  dispose(): Promise<void>;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** The production kernel host, with each diskfs volume on an in-memory disk instead of IndexedDB. */
class InMemoryDiskKernelHost extends VfsKernelWorkerHost {
  protected override async openIndexedDbDisk(): Promise<OpenedDisk> {
    return { disk: new FaultingMemoryDisk(), close: async () => {} };
  }
}

function rootMount(options: TestFilesystemOptions): KernelWorkerMountConfig {
  if (options.storage !== "disk") return { at: "/", type: "tmpfs", rootMode: 0o755 };
  // A unique workspace keeps concurrent fixtures out of each other's takeover channel.
  return { at: "/", type: "diskfs", backend: "indexeddb", workspace: crypto.randomUUID() };
}

/**
 * Serve kernel requests that arrive on `port`. The host lives only in this scope, so once the
 * port's listener is cleared nothing reaches it, even while the caller still holds the fixture.
 */
function serveKernel(port: MessagePort): void {
  const kernel = new InMemoryDiskKernelHost((event) => port.postMessage(event));
  port.onmessage = (event: MessageEvent) => {
    void kernel.handleRequest(event.data as KernelWorkerRequest).then(({ response, transfer }) => {
      port.postMessage(response, transfer ?? []);
    });
  };
}

/** Create an empty filesystem. Open roots with `root(path, options)`, as on `runtime.filesystem`. */
export async function createTestFilesystem(
  options: TestFilesystemOptions = {},
): Promise<TestFilesystem> {
  const channel = new MessageChannel();
  serveKernel(channel.port1);
  // Terminating a Worker frees its kernel. Here the caller may keep the fixture after disposal, so
  // clearing the listener is what lets the kernel and its file data be collected.
  const closePorts = (): void => {
    channel.port1.onmessage = null;
    channel.port1.close();
    channel.port2.close();
  };
  const config = {
    mounts: [rootMount(options)],
    tmpfsBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
  };
  const client = await VfsWorkerHostClient.open(config, {
    worker: channel.port2 as unknown as Worker,
  }).catch((error: unknown) => {
    closePorts();
    throw error;
  });
  let disposing: Promise<void> | undefined;
  return {
    root: (path, rootOptions) => client.root(path, rootOptions),
    sync: () => client.sync(),
    reconcile: (volume, operation) => client.reconcile(volume, operation),
    dispose() {
      disposing ??= client.dispose().finally(closePorts);
      return disposing;
    },
  };
}
