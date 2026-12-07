import type { afterEach } from "bun:test";
import { createRuntime, type Runtime } from "../../index.js";
import { allocateSharedControl } from "../../memory/allocator.js";
import { installFakeBrowserStorage, type FakeBrowserStorage } from "./fake-browser-storage.js";
import { kernelWorkerClass } from "./runtime-kernel-worker.js";

/**
 * Per-test cleanup for runtime and workspace tests on fake browser storage. Call once at the top
 * of a test file: cleanups run after each test, last registered first, and a failing one does
 * not skip the rest. `releases` run before every cleanup, so a disposal never joins a request
 * a test still holds. A test whose runtime is still installed as the realm's shared-control
 * allocator afterwards fails: every later test in the process would charge that runtime.
 */
export function catalogMountHarness(register: typeof afterEach) {
  const cleanup: (() => unknown)[] = [];
  const releases: (() => void)[] = [];
  register(async () => {
    for (const release of releases.splice(0)) release();
    for (const stop of cleanup.splice(0).reverse())
      await Promise.resolve()
        .then(stop)
        .catch(() => {});
    assertNoRealmAllocator();
  });

  const withBrowserStorage = (): FakeBrowserStorage => {
    const storage = installFakeBrowserStorage();
    cleanup.push(() => storage.restore());
    return storage;
  };

  const memoryRuntime = (): Runtime => {
    const Kernel = kernelWorkerClass();
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new Kernel() as unknown as Worker },
    });
    cleanup.push(() => runtime.dispose());
    return runtime;
  };

  return { cleanup, releases, withBrowserStorage, memoryRuntime };
}

/** A kept page keeps its allocator, so such a test belongs in its own Bun process. */
function assertNoRealmAllocator(): void {
  let standalone = false;
  allocateSharedControl(1, (length) => {
    standalone = true;
    return new SharedArrayBuffer(length);
  });
  if (!standalone) throw new Error("A runtime's shared-control allocator outlived its test");
}

// Settle through `.then`: Bun's `expect(promise).rejects` does not pump Worker replies.
export function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  );
}

export const diskMount = (workspace: string, at = "/mnt") =>
  ({ at, type: "diskfs", workspace, createMountPoint: true }) as const;

export const volumeName = (id: string): string => `waffle-diskfs-${id}`;
