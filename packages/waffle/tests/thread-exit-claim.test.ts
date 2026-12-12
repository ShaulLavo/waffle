import { expect, test } from "bun:test"
import { selectRowExit } from "../browser/worker/process-bindings.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { Wasi } from "../core/wasi.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { F_SETLK, F_WRLCK } from "../core/wasi/lock-commands.js"
import { O_CREAT } from "../core/wasi/preview1-flags.js"
import { ArbiterState, readArbiter } from "../proc/directory/arbiter.js"
import { claimOutcome } from "../proc/outcome.js"
import { Signal } from "../proc/types.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { LockStyle } from "../vfs/locks.js"
import { createSiblingVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { openLane, relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import { writeText } from "./fixtures/relay-lanes.js"
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js"

const EXIT_CODE = 45
const signal = { kind: "signaled", code: Signal.SIGKILL } as const
const conflict = { style: LockStyle.OFD, type: "exclusive" } as const

// The launcher race checks the blocked write. Here the same thread entry runs synchronously,
// so main can inspect the actual kernel slot and lock on both sides of the selection.
test("T-I9: a thread's proc_exit selects before cleanup and leaves the slot and lock for main", async () => {
  const guest = new WebAssembly.Module(
    await compileWat(
      "claim-before-cleanup",
      `(module
    (import "env" "memory" (memory 1 1 shared))
    (import "runtime_fs" "fd_lock" (func $lock (param i32 i32 i32 i32 i64 i64 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (func (export "wasi_thread_start") (param $tid i32) (param $fd i32)
      (if (call $lock (local.get $fd) (i32.const ${F_SETLK}) (i32.const ${F_WRLCK}) (i32.const 0)
        (i64.const 0) (i64.const 0) (i32.const 0)) (then unreachable))
      (call $exit (i32.const ${EXIT_CODE}))))`,
    ),
  )
  const identity = createTestVfsIdentity()
  const main = createKernelLane(connectTestVfsIdentity(identity), relayLanePreview1())
  const sibling = connectTestVfsIdentity(createSiblingVfsIdentity(identity))
  const fs = new VfsRuntimeClient(sibling.client)
  try {
    const { fd, errno } = openLane(main, "locked", {
      oflags: O_CREAT,
      rights: RIGHT_FD_READ | RIGHT_FD_WRITE,
    })
    expect(errno).toBe(0)
    const row = workerProcessState(createWorkerProcessTransport({ capacity: 4 }))
    const select = selectRowExit(row)
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
    const held = () => main.fs.client.fcntlGetLockSync(fd, conflict)
    const wasi: Wasi = new Wasi({
      args: [],
      env: {},
      fs,
      threaded: true,
      preopens: {},
      stdio: { 0: null, 1: null, 2: null },
      namespaces: { env: { memory } },
      stdout() {},
      stderr() {},
      sleep() {},
      exiting(code) {
        expect(readArbiter(row.signals.arbiter).kind).toBe(ArbiterState.RUNNING)
        expect(wasi.descriptors.peek(fd)).toBeDefined()
        expect(held()).toMatchObject({ type: conflict.type })
        select(code)
        expect(readArbiter(row.signals.arbiter).kind).toBe(ArbiterState.EXITING)
        expect(claimOutcome(row.signals.outcome, signal)).toMatchObject({
          kind: "exited",
          code: EXIT_CODE,
        })
      },
    })
    installLibcProfile(wasi)
    wasi.bindMemory(memory)
    const instance = new WebAssembly.Instance(guest, wasi.imports(guest))
    expect(wasi.enterThread(instance, 2, fd)).toBe(EXIT_CODE)
    expect(wasi.descriptors.peek(fd)).toBeUndefined()
    expect(held()).toMatchObject({ type: conflict.type })
    expect(writeText(main, fd, "still open")).toBe(0)
  } finally {
    fs.dispose()
    sibling.dispose()
    main.dispose()
  }
})
