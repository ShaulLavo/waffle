import assert from "node:assert/strict"
import { runIsolatedPages } from "../isolated-page-runner.js"
import { runtimeHostRoutes } from "../runtime-host-sources.js"
import type { Fixture } from "./build.js"
import { execute } from "./page.js"

type Run = (inputs: Parameters<typeof execute>[0]) => ReturnType<typeof execute>

// #1390: exact spawn rejects the captured stdio adopted by a secondary thread (ENOTSUP).
const spawnFailure = Buffer.from(
  "FAILED posix_spawn(&pid, path, NULL, NULL, args, env) == 0 (errno 0)\n",
)

async function compare(fixtures: Fixture[], engine: string, run: Run) {
  const inputs = fixtures.map(({ program, oracle }) => ({
    program,
    modes: oracle.map(({ mode }) => mode),
  }))
  const { reports, errors } = await run(inputs)
  const expected = fixtures.flatMap(({ program, oracle }) =>
    oracle.map((row) => ({ program, ...row })),
  )
  assert.equal(reports.length, expected.length)
  for (const [index, row] of expected.entries()) {
    const actual = reports[index]!
    const code = actual.exit?.kind === "exited" ? actual.exit.code : undefined
    const complete =
      !actual.truncated &&
      !actual.stopped &&
      actual.program === row.program &&
      actual.mode === row.mode
    const output = Buffer.from(actual.stdout)
    const passed = complete && code === row.code && output.equals(Buffer.from(row.stdout))
    const expectedFailure =
      complete && row.mode === "spawn" && code === 1 && output.equals(spawnFailure)
    console.log(
      JSON.stringify({ engine, program: row.program, mode: row.mode, passed, expectedFailure }),
    )
    if (!passed && !expectedFailure) errors.push(JSON.stringify({ engine, expected: row, actual }))
  }
  return errors
}

export function bunResults(fixtures: Fixture[]) {
  const sources = new Map(fixtures.map(({ program, wasm }) => [program, wasm]))
  return compare(fixtures, "bun", (inputs) => execute(inputs, sources))
}

export async function browsers(fixtures: Fixture[]) {
  const failures: string[] = []
  await runIsolatedPages({
    label: "pthread-conformance",
    names: ["chromium", "firefox", "webkit"],
    scratchRoot: process.env.PROCESS_SCRATCH_ROOT,
    port: 0,
    sources: { ...runtimeHostRoutes, "/pthread.js": "pthread-conformance/page.ts" },
    route(path, headers) {
      const fixture = fixtures.find(({ program }) => path === "/" + program + ".wasm")
      if (!fixture) return undefined
      return new Response(fixture.wasm, {
        headers: { ...headers, "Content-Type": "application/wasm" },
      })
    },
    async evaluate(page, { engine }) {
      const result = await compare(fixtures, engine, (inputs) =>
        page.evaluate(async (cases) => {
          const module = (await import("/pthread.js" as string)) as typeof import("./page.js")
          return module.execute(cases)
        }, inputs),
      )
      failures.push(...result)
      return result
    },
  })
  return failures
}
