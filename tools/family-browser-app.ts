import { createRuntime } from "@waffle-os/runtime"
import { runLazyBaseAcceptance } from "./family-integration.ts"

const runtime = createRuntime({
  workers: {
    fs: new URL("/fs-worker.js", location.href),
    processOwner: new URL("/process-owner-worker.js", location.href),
  },
  filesystem: { storage: "memory" },
})
try {
  const result = await runLazyBaseAcceptance(runtime, new URL("/preview1-worker.js", location.href))
  document.body.textContent = JSON.stringify({ ok: true, result })
} catch (error) {
  document.body.textContent = JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.stack : String(error),
  })
} finally {
  await runtime.dispose()
  document.body.dataset.done = "true"
  document.body.dataset.disposed = String(runtime.disposed)
}
