import { createRuntime } from "../runtime.js"
import type { ProcessExit } from "../proc/types.js"

export interface LibcFixtureReport {
  readonly stdout: string
  readonly stderr: string
  readonly exit: ProcessExit | null
}

export interface LibcFixturePhaseState {
  readonly name: string
  readonly phase: string
  readonly updatedAt: number
  readonly startStates?: unknown
  readonly workerMemory?: unknown
}

const decoder = new TextDecoder()

type PhaseHost = typeof globalThis & {
  __waffleLibcPhase?: LibcFixturePhaseState
  __waffleLibcSnapshot?: () => Promise<LibcFixturePhaseState | null>
}

function recordPhase(name: string, phase: string): void {
  ;(globalThis as PhaseHost).__waffleLibcPhase = {
    name,
    phase,
    updatedAt: Date.now(),
  }
}

/**
 * @browserEntry Runs a libc C fixture as an installed command on real Preview 1 Workers, from
 * the root directory of an in-memory filesystem.
 */
export async function runLibcFixture(
  name: string,
  source: Uint8Array,
  args: readonly string[] = [],
  extraPrograms: Readonly<Record<string, Uint8Array>> = {},
): Promise<LibcFixtureReport> {
  recordPhase(name, "create-runtime")
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  })
  const host = globalThis as PhaseHost
  host.__waffleLibcSnapshot = async () => {
    const base = host.__waffleLibcPhase
    if (!base) return null
    try {
      const processes = await runtime.processes()
      return {
        ...base,
        startStates: processes.startStates(),
        workerMemory: processes.workerMemory(),
      }
    } catch {
      return base
    }
  }
  try {
    runtime.registerAdapter("libc-fixture", (context, service) =>
      service.launchWorker(context, {
        worker: "/preview1-worker.js",
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    )
    const path = `/${name}`
    recordPhase(name, "write-file")
    await runtime.filesystem.writeFile(path, source, { mode: 0o755 })
    runtime.registerProgram(path, { adapter: "libc-fixture", source })
    for (const [extraPath, extraBytes] of Object.entries(extraPrograms)) {
      await runtime.filesystem.writeFile(extraPath, extraBytes, { mode: 0o755 })
      runtime.registerProgram(extraPath, { adapter: "libc-fixture", source: extraBytes })
    }
    // A hang cap only; each fixture finishes in well under a second.
    recordPhase(name, "run")
    const result = await runtime.run(path, Array.from(args), {
      deadlineMs: 60_000,
      env: { WAFFLE_TEST_CPUS: String(navigator.hardwareConcurrency) },
    })
    return {
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
      exit: result.exit,
    }
  } finally {
    recordPhase(name, "dispose")
    try {
      await runtime.dispose()
      recordPhase(name, "done")
    } finally {
      host.__waffleLibcSnapshot = undefined
    }
  }
}
