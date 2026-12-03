import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { VfsError, type RuntimeStartupStage } from "../vfs/runtime-bridge.js";

// The removed startup-trace helper validated per-realm timestamps and backend-specific stages.
// Phase 5 exposes lifecycle stages and typed VFS errors instead of that trace.
class FailingWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage(message: { id: number }) {
    queueMicrotask(() =>
      this.onmessage?.({
        data: {
          id: message.id,
          ok: false,
          code: "UNSUPPORTED_FORMAT",
          message: "unsupported format",
        },
      } as MessageEvent),
    );
  }
  terminate() {}
}

test("unsupported storage format has a typed startup error", async () => {
  const stages: RuntimeStartupStage[] = [];
  const worker = new FailingWorker();
  const fs = new SharedFilesystem({ worker: () => worker as unknown as Worker }, (stage) =>
    stages.push(stage),
  );
  try {
    await expect(fs.ready()).rejects.toMatchObject({
      name: "VfsError",
      code: "UNSUPPORTED_FORMAT",
      vfs: "waffle-vfs-memory",
    });
    expect(fs.state.error).toBeInstanceOf(VfsError);
    expect(stages).toEqual(["opening", "failed"]);
  } finally {
    await fs.dispose();
  }
});
