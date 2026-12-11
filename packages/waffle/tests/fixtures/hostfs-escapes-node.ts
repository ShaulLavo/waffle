import { ESCAPE_SCENARIOS } from "../support/hostfs-escapes.js"

// Runs every host-mount escape scenario in this runtime and prints one JSON result per scenario.
const results: { readonly name: string; readonly error?: string }[] = []
for (const scenario of ESCAPE_SCENARIOS) {
  try {
    await scenario.run()
    results.push({ name: scenario.name })
  } catch (error) {
    results.push({
      name: scenario.name,
      error: error instanceof Error ? error.stack : String(error),
    })
  }
}
process.stdout.write(`${JSON.stringify(results)}\n`)
