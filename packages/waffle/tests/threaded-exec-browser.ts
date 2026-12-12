import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { threadExec, execSuccessor, successorCode, successorPath } from "./fixtures/thread-exec.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { check, deadline, until } from "./threads-runtime-regression-controls.js"

/** @browserEntry */
export async function runThreadedExec(secondary: boolean, raw: boolean) {
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const errors: string[] = []
  const runtime = createThreadRuntime(false, errors)
  try {
    const earlier = new Set(runtime.sharedMemory.snapshot().sharedGuests.map(({ id }) => id))
    const backings = () =>
      runtime.sharedMemory.snapshot().sharedGuests.filter(({ id }) => !earlier.has(id))
    const source = "/bin/threaded"
    const programs = [
      { path: source, source: async () => threadExec(secondary) },
      { path: successorPath, source: async () => execSuccessor() },
    ]
    if (raw) {
      for (const program of programs)
        await runtime.filesystem.writeFile(program.path, await program.source(), { mode: 0o755 })
    } else
      await installPrograms(runtime, [defineProgramPackage({ name: "threaded-exec", programs })])
    const command = runtime.spawn(source, [])
    const { exit, stderr } = await deadline(command.result, "threaded exec did not settle")
    check(
      exit?.kind === "exited" && exit.code === successorCode,
      JSON.stringify({
        secondary,
        raw,
        exit,
        stderr,
        errors,
        workers: images.images.size,
        started: images.started.size,
      }),
    )
    check(
      images.started.size === 1 && images.images.size === 3,
      "expected one sibling and one successor",
    )
    await until(
      () => backings().length === 2 && backings().every(({ fence }) => fence === "passed"),
      "both images fences",
    )
    check(
      Array.from(images.images).every((image) => images.stopped.has(image)),
      "Worker survived exec",
    )
    check(errors.length === 0, errors.join("\n"))
    return { secondary, raw, code: exit.code, images: images.images.size }
  } finally {
    restore()
    await runtime.dispose()
  }
}
