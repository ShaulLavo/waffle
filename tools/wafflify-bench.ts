// Queue one serial batch. A bench reservation alone can admit several comparisons.
import { execFileSync } from "node:child_process"
import { dirname, resolve } from "node:path"
import { Job, prepare } from "./wafflify/session.ts"

const [queue, command, corpus, output, selection] = process.argv.slice(2)
if (!queue || !command || !corpus || !output) {
  throw new Error("Expected <queue executable> <producer|g4> <corpus> <output> [program]")
}
const inside = "WAFFLIFY_BENCH_LABEL"
const engines = ["node", "chromium", "firefox"]
const pauseMs = 5000
const label = "wafflify-" + process.pid
const args = selection ? [corpus, output, selection] : [corpus, output]

function otherBench(status: string, ownLabel: string) {
  const active = status.split("\nwaiting:")[0]!
  const benches = active.split("\n").filter((line) => line.includes("(bench,"))
  if (!benches.some((line) => line.trimStart().startsWith(ownLabel + " "))) {
    throw new Error("Missing benchmark reservation")
  }
  return benches.length > 1
}

function measure(job: string, target: string) {
  const driver = resolve(import.meta.dirname, "wafflify-measure.ts")
  const cores = target === engines[0] ? "4,6" : "4,6,8,10"
  execFileSync("taskset", ["-c", cores, "bun", driver, job, target].concat(args), {
    stdio: "inherit",
  })
}

const ownLabel = process.env[inside]
if (!ownLabel) {
  const run = [
    corpus,
    "bun",
    queue,
    "--class",
    "bench",
    "--net",
    "loopback",
    label,
    "--",
    "env",
    inside + "=" + label,
    "bun",
    import.meta.path,
    queue,
    command,
  ]
  execFileSync("flock", run.concat(args), { stdio: "inherit" })
} else {
  const status = resolve(dirname(queue), "status.js")
  while (otherBench(execFileSync("bun", [status], { encoding: "utf8" }), ownLabel)) {
    await Bun.sleep(pauseMs)
  }
  if (command !== Job.g4) measure(prepare, command)
  for (const engine of engines) measure(command === Job.g4 ? Job.g4 : Job.compile, engine)
}
