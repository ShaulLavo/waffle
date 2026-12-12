import { copyFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { prepareWafflify, WAFFLIFY_ASSETS } from "./tooling/program-tools-package.js"

const root = import.meta.dir
if (typeof Bun.Transpiler !== "function") {
  throw new Error(
    "Waffle prepare requires Bun's TypeScript build tools; install with Bun rather than a package manager that skips prepare scripts.",
  )
}
const { buildNodeModules } = await import("./build")
prepareWafflify(root)
await buildNodeModules(root)
for (const asset of [WAFFLIFY_ASSETS.module, WAFFLIFY_ASSETS.checksum])
  copyFileSync(join(root, "interrupt", asset), join(root, "dist/interrupt", asset))
const required = [
  "dist/index.js",
  `dist/interrupt/${WAFFLIFY_ASSETS.module}`,
  "tooling/program/program-build-tools.ts",
  "dist/tooling/program/program-build-tools.js",
  "dist/browser/net/network.wasm",
  "dist/browser/net/network.buffer.js",
  "dist/core/index.js",
  "dist/core/memory-views.js",
  "dist/vfs/index.js",
  "dist/workspaces.js",
  "dist/proc/index.js",
  "dist/link/index.js",
]
const missing = required.filter((path) => !existsSync(join(root, path)))
if (missing.length)
  throw new Error(`Waffle prepare did not emit required Node entry points: ${missing.join(", ")}`)
