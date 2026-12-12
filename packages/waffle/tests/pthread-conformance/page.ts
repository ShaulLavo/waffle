import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { createThreadRuntime } from "../threads-runtime-host.js"
import { deadline } from "../threads-runtime-regression-controls.js"

type Input = { program: string; modes: string[] }
type Sources = Map<string, Uint8Array<ArrayBuffer>>

const executable = (program: string) => "/bin/" + program

async function load(program: string) {
  const response = await fetch("/" + program + ".wasm")
  if (!response.ok) throw new Error(`${program} fetch failed: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

export async function execute(inputs: Input[], local?: Sources) {
  const errors: string[] = []
  const runtime = createThreadRuntime(local !== undefined, errors)
  try {
    const programs = inputs.map(({ program }) => ({
      path: executable(program),
      source: async () => local?.get(program) ?? load(program),
    }))
    await installPrograms(runtime, [
      defineProgramPackage({ name: "pthread-conformance", programs }),
    ])
    const reports = []
    for (const { program, modes } of inputs) {
      for (const mode of modes) {
        const command = runtime.spawn(executable(program), [mode], { deadlineMs: 30_000 })
        const result = await command.result
        reports.push({
          program,
          mode,
          exit: result.exit,
          truncated: result.stdout.truncated,
          stopped: result.stopRequested,
          stdout: Array.from(result.stdout.bytes),
          stderr: new TextDecoder().decode(result.stderr.bytes),
        })
      }
    }
    return { reports, errors }
  } finally {
    await deadline(runtime.dispose(), "pthread disposal hung")
  }
}
