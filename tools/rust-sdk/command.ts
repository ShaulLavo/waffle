import assert from "node:assert/strict"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"
import { createRuntime, type Runtime, type RuntimeOptions } from "../../packages/waffle/runtime.ts"

export async function withCommand(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
  exercise: (runtime: Runtime) => Promise<void>,
  options?: RuntimeOptions,
) {
  assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: false }), { valid: true })
  const runtime = createRuntime(options)
  const ledger = runtime.sharedMemory
  const earlier = new Set(ledger.snapshot().sharedGuests.map(({ id }) => id))
  try {
    await runtime.filesystem.mkdirp("/work")
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "rust",
        programs: [{ path, source: async () => bytes }],
      }),
    ])
    await exercise(runtime)
  } finally {
    await runtime.dispose()
  }
  // Disposal must await the images fence. A collected backing may already be absent.
  for (const backing of ledger.snapshot().sharedGuests) {
    if (earlier.has(backing.id)) continue
    assert.equal(backing.phase, "awaiting-collection")
    assert.equal(backing.fence, "passed")
    assert.deepEqual(backing.aliases, { reserved: 0, transferred: 0, retained: 0 })
  }
}
