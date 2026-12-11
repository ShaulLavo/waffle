import { createRuntime } from "@waffle-os/runtime"
import { FamilyBrowserRoute } from "./family-browser-routes.ts"
import { runLazyBaseAcceptance } from "./family-integration.ts"

const runtime = createRuntime({
  workers: {
    fs: new URL(FamilyBrowserRoute.FS_WORKER, location.href),
    processOwner: new URL(FamilyBrowserRoute.PROCESS_OWNER_WORKER, location.href),
  },
  filesystem: { storage: "memory" },
})
try {
  const result = await runLazyBaseAcceptance(
    runtime,
    new URL(FamilyBrowserRoute.PREVIEW1_WORKER, location.href),
  )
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
