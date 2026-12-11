import { mock } from "bun:test"
import { resolve } from "node:path"

const browser = {
  browserType: () => ({ name: () => "chromium" }),
  version: () => "fixture",
  newContext: async () => ({
    browser: () => browser,
    newPage: async () => ({
      evaluate: async () => ({ indexeddb: ["existing case"], opfs: [] }),
    }),
    close: async () => {},
  }),
}

// The module is not loaded yet, so registering returns nothing to wait for; Bun runs the
// factory on first import.
void mock.module(resolve(import.meta.dir, "../../testing/browser-runner-lifecycle.ts"), () => ({
  engines: { chromium: {} },
  browserBundle: async () => "",
  BrowserRunnerLifecycle: class {
    scratch = ""
    async init() {}
    serve() {
      return "http://localhost/"
    }
    async launch() {
      return browser
    }
    async closeBrowser() {}
    async close() {}
  },
}))
// The module is not loaded yet, so registering returns nothing to wait for; Bun runs the
// factory on first import.
void mock.module(
  resolve(import.meta.dir, "../../testing/storage-navigation-diagnostics.ts"),
  () => ({
    NavigationDiagnostics: class {},
    formatNavigationServerEvent: () => "",
    runStoragePage: ({ run }: { run: () => Promise<unknown> }) => run(),
  }),
)
