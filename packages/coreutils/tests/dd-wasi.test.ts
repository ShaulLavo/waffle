import assert from "node:assert/strict"
import { test } from "bun:test"
import type { Runtime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"
import { nativeOracleEnvironment, sha256 } from "../../../tools/native-program-oracle.ts"
import {
  departedThreads,
  ownedThreads,
  programThreadRuntime,
  threadBaseline,
} from "../../../tools/thread-diagnostics.ts"
import { coreutils } from "../src/index.ts"
import {
  DdDestination,
  ddInputs,
  ddOutput,
  ddRecording,
  ddSummary,
  type DdCase,
  type DdObservation,
} from "./helpers/dd-cases.ts"

const directory = "/workspace/dd"
const output = `${directory}/${ddOutput}`
const decoder = new TextDecoder()
type Recorded = DdCase & DdObservation

async function copy(runtime: Runtime, recorded: Recorded, input: string | Uint8Array) {
  await runtime.filesystem.remove(output)
  const baseline = threadBaseline(runtime)
  const pipe = recorded.piped ? new TransformStream<Uint8Array, Uint8Array>() : undefined
  const command = runtime.spawn("/usr/bin/dd", recorded.args, {
    cwd: directory,
    env: nativeOracleEnvironment,
    stdin: pipe?.readable ?? "closed",
    stdout: { limitBytes: recorded.outputBytes + 1 },
  })
  let live: number[] | undefined
  try {
    if (pipe) {
      live = await ownedThreads(runtime, baseline, recorded.threads)
      const writer = pipe.writable.getWriter()
      await writer.write(typeof input === "string" ? new TextEncoder().encode(input) : input)
      await writer.close()
    }
  } catch (error) {
    await command.kill()
    throw error
  }
  const result = await command.result
  const stderr = decoder.decode(result.stderr.bytes)
  assert.equal(result.exit?.kind, "exited", stderr)
  assert.equal(result.exit.code, recorded.status, stderr)
  assert.equal(result.stdout.truncated, false)
  assert.equal(result.stderr.truncated, false)
  const bytes =
    recorded.destination === DdDestination.Stdout
      ? result.stdout.bytes
      : await runtime.filesystem.readFile(output, { maxBytes: recorded.outputBytes + 1 })
  assert.ok(bytes, recorded.name)
  assert.equal(bytes.length, recorded.outputBytes, recorded.name)
  assert.equal(sha256(bytes), recorded.outputSha256, recorded.name)
  // Only the progress thread prints these final counts. Upstream joins it before returning.
  assert.deepEqual(ddSummary(stderr), recorded.summary, recorded.name)
  const departed = departedThreads(runtime, baseline)
  assert.equal(departed.length, recorded.threads, recorded.name)
  if (live) assert.deepEqual(departed, live)
}

test("threaded uutils dd writes native bytes and joins its progress thread", async () => {
  const runtime = programThreadRuntime()
  try {
    await installPrograms(runtime, [coreutils.pick("dd")])
    const inputs = ddInputs()
    await runtime.filesystem.mkdirp(directory)
    for (const [name, content] of Object.entries(inputs))
      await runtime.filesystem.writeFile(`${directory}/${name}`, content)
    for (const recorded of ddRecording().cases)
      await copy(runtime, recorded, inputs[recorded.input])
  } finally {
    await runtime.dispose()
  }
}, 120_000)
