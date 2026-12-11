import { median, rounds, type Samples } from "./statistics.ts"

export const Program = { dash: "dash", python: "python", bun: "bun", git: "git" } as const
export type Program = (typeof Program)[keyof typeof Program]
export const prepare = "static"
export const Job = { compile: "compile", g4: "g4" } as const
export type Job = (typeof Job)[keyof typeof Job]
const Arm = { v0: "v0", v1b: "v1b", transform: "transform" } as const
type Arm = keyof Samples
const order = Object.values(Arm)
const compileRounds = 5
const dashLoop = "i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done; echo $i"
const pythonLoop = "s=0\nfor i in range(3000000): s+=i*i%7\nprint(s)"

interface Workload {
  args: string[]
  env: Record<string, string>
  files?: Record<string, string | Uint8Array>
  directories?: boolean
}
type Run = (
  module: WebAssembly.Module,
  options: Workload,
) => {
  stdout: string
  stderr: string
  error?: string
  exitCode: number
  forks: unknown[]
}

// The frozen corpus includes the original 2c synchronous hosts and project generator.
interface Hosts {
  plain: Run
  transform: Run
  bunProject(modules: number, units: number): Record<string, string>
}

type Load = (file: string) => Promise<Uint8Array<ArrayBuffer>>

async function workload(program: Program, hosts: Hosts, load: Load): Promise<Workload> {
  switch (program) {
    case Program.dash:
      return { args: ["dash", "-c", dashLoop], env: { PATH: "/bin" } }
    case Program.python:
      return {
        args: ["python3", "-S", "-c", pythonLoop],
        env: { PYTHONHOME: "/usr/local", PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
        files: {
          "/usr/local/lib/python315.zip": await load("python315.zip"),
          "/usr/local/lib/python3.15/lib-dynload/.keep": "",
        },
      }
    case Program.bun:
      return {
        args: ["bun", "build", "/project/src/entry.ts", "--minify"],
        env: { HOME: "/", PATH: "/bin" },
        files: hosts.bunProject(16, 300),
        directories: true,
      }
    case Program.git:
      throw new Error("Git has no checkpoint 2c workload")
  }
}

function cpuMs() {
  if (typeof process === "undefined") return undefined
  const { user, system } = process.cpuUsage()
  return (user + system) / 1000
}

// A distinct custom section per sample defeats compiled-module caching.
const uniqueSection = Uint8Array.of(0, 10, 1, 0x75, 0, 0, 0, 0, 0, 0, 0, 0)
function compile(bytes: Uint8Array) {
  const cpu: number[] = []
  const wall = Array.from({ length: compileRounds }, (_, index) => {
    const fresh = new Uint8Array(bytes.length + uniqueSection.length)
    fresh.set(bytes)
    fresh.set(uniqueSection, bytes.length)
    new DataView(fresh.buffer).setFloat64(
      fresh.length - Float64Array.BYTES_PER_ELEMENT,
      index + Math.random(),
    )
    const start = cpuMs()
    const before = performance.now()
    new WebAssembly.Module(fresh)
    const elapsed = performance.now() - before
    if (start !== undefined) cpu.push(cpuMs()! - start)
    return elapsed
  })
  return {
    medianMs: median(wall),
    wall,
    medianCpuMs: cpu.length ? median(cpu) : undefined,
  }
}

function measure(run: Run, module: WebAssembly.Module, options: Workload) {
  const start = cpuMs()
  const before = performance.now()
  const result = run(module, options)
  const wall = performance.now() - before
  const cpu = start === undefined ? undefined : cpuMs()! - start
  if (result.error || result.exitCode !== 0 || result.forks.length || !result.stdout) {
    throw new Error(`Invalid fork-free result ${result.exitCode} ${result.error ?? result.stderr}`)
  }
  return { wall, cpu, stdout: result.stdout, stderr: result.stderr }
}

export function rotation(round: number) {
  return order.map((_, index) => order[(index + round) % order.length]!)
}

export async function session(job: Job, program: Program, load: Load, hostUrl: string) {
  const transform = await load(Arm.transform)
  if (job === Job.compile) {
    return { plain: compile(await load("plain")), transform: compile(transform) }
  }
  const hosts: Hosts = await import(hostUrl)
  const options = await workload(program, hosts, load)
  const modules: Record<Arm, WebAssembly.Module> = {
    v0: new WebAssembly.Module(await load(Arm.v0)),
    v1b: new WebAssembly.Module(await load(Arm.v1b)),
    transform: new WebAssembly.Module(transform),
  }
  const wall: Samples = { v0: [], v1b: [], transform: [] }
  const cpu: Samples = { v0: [], v1b: [], transform: [] }
  let expected: ReturnType<typeof measure> | undefined
  for (let round = 0; round <= rounds; round++) {
    for (const arm of rotation(round)) {
      const run = arm === Arm.transform ? hosts.transform : hosts.plain
      const sample = measure(run, modules[arm], options)
      expected ??= sample
      if (sample.stdout !== expected.stdout || sample.stderr !== expected.stderr) {
        throw new Error(`${arm} output differs in round ${round}`)
      }
      if (!round) continue
      wall[arm].push(sample.wall)
      if (sample.cpu !== undefined) cpu[arm].push(sample.cpu)
    }
  }
  return { wall, cpu: cpu.v0.length ? cpu : undefined }
}
