import assert from "node:assert/strict"
import { dirname, resolve } from "node:path"
import { readFileSync } from "node:fs"
import { test } from "bun:test"
import { installPrograms } from "@waffle-os/runtime/programs"
import { nativeOracleEnvironment } from "../../../tools/native-program-oracle.ts"
import { preparedReceiptOf } from "../../../tools/program-wafflify.ts"
import {
  departedThreads,
  programThreadRuntime,
  threadBaseline,
} from "../../../tools/thread-diagnostics.ts"
import { threadGateDirectory } from "../scripts/build-config.ts"
import {
  rgThreadRecording,
  rgThreadTree,
  sortedLines,
  searchThreads,
} from "./helpers/rg-thread-cases.ts"

const tree = "/workspace/tree"
const decoder = new TextDecoder()
const executable = "/usr/bin/rg"

test("rg -j4 prints the native line set from sibling threads", async () => {
  const runtime = programThreadRuntime()
  try {
    const receipt = JSON.parse(
      readFileSync(resolve(threadGateDirectory, "rg-program.json"), "utf8"),
    )
    await installPrograms(runtime, [
      {
        name: "ripgrep-threads",
        programs: [
          {
            path: executable,
            prepared: preparedReceiptOf(receipt),
            source: async () => readFileSync(resolve(threadGateDirectory, "rg.wasm")),
          },
        ],
      },
    ])
    for (const [path, content] of Object.entries(rgThreadTree())) {
      const full = `${tree}/${path}`
      await runtime.filesystem.mkdirp(dirname(full))
      await runtime.filesystem.writeFile(full, content)
    }
    for (const recorded of rgThreadRecording().cases) {
      const baseline = threadBaseline(runtime)
      const result = await runtime.run(executable, recorded.args, {
        cwd: tree,
        env: nativeOracleEnvironment,
      })
      const stderr = decoder.decode(result.stderr.bytes)
      assert.equal(result.exit?.kind, "exited", `${recorded.name}: ${stderr}`)
      assert.equal(result.exit.code, recorded.status, stderr)
      assert.equal(result.stdout.truncated, false)
      assert.equal(result.stderr.truncated, false)
      assert.deepEqual(sortedLines(decoder.decode(result.stdout.bytes)), recorded.sortedLines)
      assert.equal(stderr, recorded.stderr, recorded.name)
      assert.equal(departedThreads(runtime, baseline).length, searchThreads, recorded.name)
    }
  } finally {
    await runtime.dispose()
  }
}, 120_000)
