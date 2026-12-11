import { fileURLToPath } from "node:url"
import { runtimeHostEntries } from "./runtime-host-entries.js"

/** The sources of `runtimeHostEntries`, keyed by served name without the leading slash. */
export const runtimeHostSources = {
  [runtimeHostEntries.fs]: fileURLToPath(new URL("../browser/fs-worker.ts", import.meta.url)),
  [runtimeHostEntries.processOwner]: fileURLToPath(
    new URL("../browser/process-owner-worker.ts", import.meta.url),
  ),
  [runtimeHostEntries.preview1]: fileURLToPath(
    new URL("../browser/preview1-worker.ts", import.meta.url),
  ),
  [runtimeHostEntries.notification]: fileURLToPath(
    new URL("../browser/notification-worker.ts", import.meta.url),
  ),
} as const

/** The same sources keyed by served path, for runners that route by absolute path. */
export const runtimeHostRoutes = Object.fromEntries(
  Object.entries(runtimeHostSources).map(([name, source]) => [`/${name}`, source]),
)
