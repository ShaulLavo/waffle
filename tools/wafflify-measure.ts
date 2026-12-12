// See tools/wafflify/README.md for inputs and invocation.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { digest, request } from "./wafflify/corpus.ts"
import { engines, runEngine } from "./wafflify/engine.ts"
import { Job, Program, prepare } from "./wafflify/session.ts"
import { summarize } from "./wafflify/statistics.ts"

const pending = "pending fork support"
const [command, target, corpus, output, selected] = process.argv.slice(2)
if (!target || !corpus || !output) {
  throw new Error(
    "Expected static <producer> or compile|g4 <engine>, then <corpus> <output> [program]",
  )
}
const programs = Object.values(Program).filter((program) => !selected || program === selected)
if (!programs.length) throw new Error("Unknown program " + selected)
mkdirSync(output, { recursive: true })

function size(path: string) {
  const bytes = readFileSync(path)
  return { raw: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length, sha256: digest(bytes) }
}

function produce(binary: string, base: string, input: string) {
  const plainPath = base + ".plain.wasm"
  const transformPath = base + ".transform.wasm"
  const rawPath = base + ".fork.wasm"
  const start = performance.now()
  const child = Bun.spawnSync([binary, input, plainPath, transformPath, rawPath])
  const wallMs = performance.now() - start
  if (!child.success) throw new Error(child.stderr.toString() || "Measurement producer failed")
  const { user, system } = child.resourceUsage.cpuTime
  const plain = size(plainPath)
  const transform = size(transformPath)
  return {
    ...JSON.parse(child.stdout.toString()),
    input: digest(readFileSync(input)),
    producer: { wallMs, cpuMs: Number(user + system) / 1000 },
    plain,
    transform,
    forkOnly: size(rawPath),
    delta: { raw: transform.raw - plain.raw, gzip: transform.gzip - plain.gzip },
    fork: { firstInPage: pending, inLoopPostFork: pending },
  }
}

for (const program of programs) {
  const base = resolve(output, program)
  if (command === prepare) {
    const report = produce(target, base, resolve(corpus, program + ".in.wasm"))
    writeFileSync(base + ".json", JSON.stringify(report, null, 2))
    console.log(program, report)
    continue
  }
  if ((command !== Job.compile && command !== Job.g4) || !engines.includes(target)) {
    throw new Error("Expected compile or g4 and one of " + engines.join(", "))
  }
  if (command === Job.g4 && program === Program.git) {
    if (selected) throw new Error("Git has no fork-free workload")
    continue
  }
  const inputs = request(command, program, corpus, output)
  const { version, result } = await runEngine(target, inputs)
  const summary = result.wall
    ? { wall: summarize(result.wall), cpu: result.cpu && summarize(result.cpu) }
    : result
  const row = {
    program,
    engine: target,
    version,
    command,
    summary,
    result,
    transform: digest(readFileSync(inputs.files.transform!)),
  }
  writeFileSync(`${base}.${target}.${command}.json`, JSON.stringify(row, null, 2))
  console.log(program, target, version, summary)
}
