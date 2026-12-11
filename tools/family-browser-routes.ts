/** The paths the family browser runner serves its bundles at, shared with the page that loads them. */
export const FamilyBrowserRoute = {
  APP: "/app.js",
  FS_WORKER: "/fs-worker.js",
  PROCESS_OWNER_WORKER: "/process-owner-worker.js",
  PREVIEW1_WORKER: "/preview1-worker.js",
} as const
