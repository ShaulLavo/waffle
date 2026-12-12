import {
  createRuntime,
  createWafflifyTestRuntime,
  type Runtime,
  type RuntimeOptions,
} from "../runtime.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/platform.js"
import { WAFFLIFY_MAXIMUM_BYTES } from "../memory/wafflify-limits.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../memory/shared-memory-refusal.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { ProgramLoadKind, ProcessExitKind, Signal } from "../proc/types.js"
import { greetingWasm } from "./interrupt-admitted-fixture.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

const executable = {
  registered: "/bin/registered",
  raw: "/raw.wasm",
  spin: "/bin/spin",
  cold: "/bin/cold",
} as const
const stdout = {
  registered: "registered ran\n",
  raw: "leased file ran\n",
  spin: "ready\n",
  cold: "cold tool\n",
} as const
const decode = new TextDecoder()
// Include ordinary Worker control grants and outstanding cleanup, while
// keeping the entire page one Wasm page below a single tool reservation.
export const guestBudget = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(WAFFLIFY_MAXIMUM_BYTES - PAGE_BYTES),
  counts: { privateMemory: true, sharedMemory: true, fixedBuffer: true },
})
const launchOptions = { deadlineMs: SUBPROCESS_TEST_MS }

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason)
}

export function smallGuest(text: string) {
  return greetingWasm(text, { fixedMemory: true })
}

async function run(runtime: Runtime, path: string, expected: string) {
  const result = await runtime.run(path, [], launchOptions)
  const output = decode.decode(result.stdout.bytes)
  check(
    result.exit?.kind === ProcessExitKind.EXITED &&
      result.exit.code === 0 &&
      !result.stopRequested &&
      !result.stdout.truncated &&
      !result.stderr.truncated &&
      !result.stderr.bytes.length &&
      output === expected,
    JSON.stringify({ path, exit: result.exit, output, stderr: decode.decode(result.stderr.bytes) }),
  )
  return output
}

async function interrupt(runtime: Runtime) {
  const ready = Promise.withResolvers<void>()
  const command = runtime.spawn(executable.spin, [], {
    ...launchOptions,
    stdout: {
      onChunk() {
        ready.resolve()
      },
    },
  })
  await Promise.race([
    ready.promise,
    command.result.then((result) => {
      throw Error("spin exited before readiness: " + JSON.stringify(result.exit))
    }),
  ])
  await command.signal(Signal.SIGTERM)
  const result = await command.result
  check(
    result.exit?.kind === ProcessExitKind.SIGNALED &&
      result.exit.code === Signal.SIGTERM &&
      !result.stopRequested &&
      decode.decode(result.stdout.bytes) === stdout.spin &&
      !result.stdout.truncated &&
      !result.stderr.truncated &&
      result.stderr.bytes.length === 0,
    "wrong spin outcome: " + JSON.stringify(result),
  )
  return result.exit.status
}

export async function launchArm(
  rust: boolean,
  prime: boolean,
  workers?: RuntimeOptions["workers"],
) {
  const construct = rust ? createWafflifyTestRuntime : createRuntime
  const runtime = construct({
    workers,
    filesystem: { storage: "memory" },
    sharedMemory: prime ? undefined : guestBudget,
  })
  try {
    const registered = smallGuest(stdout.registered)
    const raw = smallGuest(stdout.raw)
    const spin = greetingWasm(stdout.spin, { fixedMemory: true, spin: true })
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "reload",
        programs: [
          { path: executable.registered, source: async () => registered },
          { path: executable.spin, source: async () => spin },
        ],
      }),
    ])
    await runtime.filesystem.writeFile(executable.raw, raw, { mode: 0o755 })
    const greeting = await run(runtime, executable.registered, stdout.registered)
    const file = await run(runtime, executable.raw, stdout.raw)
    const status = await interrupt(runtime)
    const memory = runtime.sharedMemory.snapshot()
    if (!prime)
      check(
        memory.budgetBytes !== null && memory.budgetBytes < WAFFLIFY_MAXIMUM_BYTES,
        "warm runtime allowed the tool",
      )
    check(
      !memory.holders.some(
        (holder) =>
          holder.label === "guest-memory" && holder.declaredBytes === WAFFLIFY_MAXIMUM_BYTES,
      ),
      "tool reservation survived processing",
    )
    return { rust, greeting, file, status, budget: memory.budgetBytes }
  } finally {
    await runtime.dispose()
  }
}

export async function refusedColdTool(workers?: RuntimeOptions["workers"]) {
  const runtime = createWafflifyTestRuntime({
    workers,
    filesystem: { storage: "memory" },
    sharedMemory: guestBudget,
  })
  try {
    let error: unknown
    await installPrograms(
      runtime,
      [
        defineProgramPackage({
          name: "cold",
          programs: [{ path: executable.cold, source: async () => smallGuest(stdout.cold) }],
        }),
      ],
      {
        onLoad(_, state) {
          if (state.kind === ProgramLoadKind.ERROR) error = state.error
        },
      },
    )
    const result = await runtime.run(executable.cold, [], launchOptions)
    check(
      result.exit?.kind === ProcessExitKind.START_FAILED && !result.stdout.bytes.length,
      "cold tool unexpectedly launched: " + JSON.stringify(result.exit),
    )
    check(
      error instanceof SharedMemoryAdmissionError &&
        error.refusal.kind === SharedMemoryRefusalKind.BUDGET &&
        error.refusal.requested === WAFFLIFY_MAXIMUM_BYTES,
      "wrong refusal: " + String(error),
    )
    return error.refusal.requested
  } finally {
    await runtime.dispose()
  }
}
