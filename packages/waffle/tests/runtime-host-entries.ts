/**
 * The Worker bundles a bundled page built on `threads-runtime-host` loads, by served name.
 * The page reads them from here and every runner that serves such a page spreads
 * `runtimeHostSources`, so a runner cannot serve the page without its Workers.
 */
export const runtimeHostEntries = {
  fs: "fs-worker.js",
  processOwner: "process-owner-worker.js",
  preview1: "preview1-worker.js",
  notification: "notification-worker.js",
} as const
