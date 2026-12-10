import { createRuntime } from "@waffle-os/runtime";
import { qualifyPython } from "./qualification.ts";
import { browserUsageCases } from "./public-usage.ts";

Reflect.set(
  globalThis,
  "pythonPackageResult",
  (async () => {
    const runtime = createRuntime({
      workers: {
        fs: "/waffle-dist/browser/fs-worker.js",
        notification: "/waffle-dist/browser/notification-worker.js",
        processOwner: "/waffle-dist/browser/process-owner-worker.js",
      },
      filesystem: { storage: "memory" },
    });
    try {
      return await qualifyPython(runtime, {
        workerUrl: new URL("/waffle-dist/browser/preview1-worker.js", location.href),
        wasmUrl: new URL("/assets/python.wasm", location.href),
        payloadUrl: new URL("/assets/python-stdlib.json", location.href),
        publicUsageCases: browserUsageCases,
      });
    } finally {
      await runtime.dispose();
      document.body.dataset.disposed = String(runtime.disposed);
    }
  })(),
);
