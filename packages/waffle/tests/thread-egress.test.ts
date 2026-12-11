import { afterEach, expect, test } from "bun:test"
import type { NetworkEgress, NetOutboundTarget } from "../browser/net/outbound.js"
import { CHILD_STATUS, spawnAndWait } from "./fixtures/sibling-spawn.js"
import { createRuntime } from "../runtime.js"
import { registerEgressProgram } from "./egress-page-programs.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  answer,
  awaitWord,
  DONE,
  keep,
  loaded,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

useGlobalWorkerRestore(afterEach)
const PARENT = "/bin/network-parent"
const CHILD = "/bin/network-child"
const WORKER = new URL("../browser/preview1-worker.ts", import.meta.url).href
const TARGET = { host: "198.51.100.42", port: 443 }
const ADDRESS = 256
const FD = 288
const NET = `
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))`
// IPv4 TCP to the test connector, in runtime_net's seven-byte address format.
const connect = `
  (i32.store (i32.const ${ADDRESS}) (i32.const 0xc6bb0101))
  (i32.store (i32.const ${ADDRESS + 4}) (i32.const 0x002a6433))
  (if (local.tee $i (call $socket (i32.const 1) (i32.const 1) (i32.const 6) (i32.const ${FD})))
    (then (call $proc_exit (local.get $i))))
  (local.set $i (call $connect ${loaded(FD)} (i32.const ${ADDRESS}) (i32.const 7)))`

async function child() {
  return compileWat(
    "network-child",
    `(module
    ${NET}
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1)
    (func (export "_start") (local $i i32) ${connect} (call $proc_exit (local.get $i))))`,
  )
}

function connector(calls: NetOutboundTarget[]): NetworkEgress {
  return {
    connect: async ({ host, port }) => {
      calls.push({ host, port })
      return {
        remote: { address: host, port, family: "IPv4" },
        readable: new ReadableStream({ start: (controller) => controller.close() }),
        writable: new WritableStream(),
      }
    },
  }
}

async function run(thread: string) {
  const calls: NetOutboundTarget[] = []
  const images = new ThreadImageWorkers()
  images.install()
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  try {
    const main = [connect, keep(0, "(local.get $i)"), spawnThread(), awaitWord(DONE)].join("\n")
    const parent = await threaded(main, thread, NET)
    await registerEgressProgram(runtime, PARENT, parent, connector(calls), WORKER)
    await registerEgressProgram(runtime, CHILD, await child(), undefined, WORKER)
    const { exit } = await runtime.run(PARENT, [])
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    expect(images.word(answer(0))).toBe(0)
    return { calls, images }
  } finally {
    await runtime.dispose()
  }
}

test(
  "a sibling connects through the same outbound grant as main",
  async () => {
    const { calls, images } = await run(connect + keep(1, "(local.get $i)"))
    expect(images.word(answer(1))).toBe(0)
    expect(calls).toEqual([TARGET, TARGET])
  },
  TEST_CAP_MS,
)

test(
  "a child spawned by a sibling inherits the process's outbound grant",
  async () => {
    const { calls, images } = await run(spawnAndWait(CHILD, 1))
    expect(images.word(answer(1))).toBeGreaterThan(0)
    expect(images.word(answer(2))).toBe(0)
    expect(images.word(CHILD_STATUS)).toBe(0)
    expect(calls).toEqual([TARGET, TARGET])
  },
  TEST_CAP_MS,
)
