import { afterEach, expect, test } from "bun:test"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { threadExec, execSuccessor, successorCode, successorPath } from "./fixtures/thread-exec.js"

const program = new ThreadedProgram()
afterEach(() => program.dispose())

for (const secondary of [false, true]) {
  test(`a ${secondary ? "secondary" : "main"} caller replaces every image including a parked sibling`, async () => {
    const command = await program.start(threadExec(secondary), undefined, [
      { path: successorPath, source: async () => execSuccessor() },
    ])
    const result = await program.settled(command)
    expect(result.exit).toMatchObject({ kind: "exited", code: successorCode })
  }, 30000)
}

test("a parked main replaces three sleeping siblings and returns only the successor's status", async () => {
  const { parkedExec } = await import("./fixtures/parked-exec.js")
  expect(await parkedExec(3, () => () => true)).toBe(true)
}, 30000)
