import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { createProcessVfsIdentity, isVfsIdentityRevoked } from "../vfs/runtime-bridge.js";

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = 0;
  postMessage(_message: unknown): void {}
  terminate(): void {
    this.terminated++;
  }
  crash(): void {
    this.onerror?.({ message: "storage worker crashed" } as ErrorEvent);
  }
}

test("filesystem worker startup failure rejects readiness and terminates the worker", async () => {
  const worker = new FakeWorker();
  const fs = new SharedFilesystem({ worker: () => worker as unknown as Worker });
  try {
    const ready = fs.ready();
    worker.crash();
    await expect(ready).rejects.toThrow("storage worker crashed");
    expect(fs.state.status).toBe("failed");
    expect(worker.terminated).toBe(1);
  } finally {
    await fs.dispose();
  }
});

test("disposing the filesystem revokes process identities allocated but not yet connected", async () => {
  const worker = new FakeWorker();
  const fs = new SharedFilesystem({ worker: () => worker as unknown as Worker });
  const pending = createProcessVfsIdentity(fs.createIdentity());
  try {
    expect(isVfsIdentityRevoked(pending)).toBe(false);
    worker.crash();
    await fs.ready().catch(() => {});
  } finally {
    await fs.dispose();
  }
  expect(isVfsIdentityRevoked(pending)).toBe(true);
});
