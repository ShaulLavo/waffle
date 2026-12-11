import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { ESCAPE_SCENARIOS } from "./support/hostfs-escapes.js"
import { makeHostScratch } from "./support/host-tree.js"

const LINUX = process.platform === "linux"
const HANG_CAP_MS = 60_000

describe.skipIf(!LINUX)("host mount containment under Bun", () => {
  for (const scenario of ESCAPE_SCENARIOS) test(scenario.name, scenario.run, HANG_CAP_MS)
})

describe.skipIf(!LINUX)("host mount containment under Node", () => {
  test(
    "every escape scenario is refused",
    async () => {
      const scratch = makeHostScratch("waffle-hostfs-node-")
      try {
        const build = await Bun.build({
          entrypoints: [join(import.meta.dir, "fixtures/hostfs-escapes-node.ts")],
          outdir: scratch.path,
          naming: "[name].mjs",
          target: "node",
          format: "esm",
        })
        expect(build.success).toBe(true)
        const ran = spawnSync("node", [join(scratch.path, "hostfs-escapes-node.mjs")], {
          encoding: "utf8",
          timeout: HANG_CAP_MS,
        })
        expect(ran.stderr).toBe("")
        expect(ran.status).toBe(0)
        const results = JSON.parse(ran.stdout) as { name: string; error?: string }[]
        expect(results.map((result) => result.name)).toEqual(
          ESCAPE_SCENARIOS.map((scenario) => scenario.name),
        )
        expect(results.filter((result) => result.error !== undefined)).toEqual([])
      } finally {
        scratch.remove()
      }
    },
    HANG_CAP_MS,
  )
})
