import { afterEach, expect, test } from "bun:test"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { omittedOr } from "../core/control/omitted.js"
import { MemoryGroups } from "../group/state.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessSupervisor } from "../proc/supervisor.js"
import { ProcessErrno, ROOT_PROCESS_CWD } from "../proc/types.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { revokeVfsIdentity as revokeFilesystem } from "../vfs/runtime-bridge.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import { noRootRecord } from "./fixtures/unused-process-filesystem.js"

// Host options default only when omitted. A `null` from an untyped caller is not an omission:
// each site below must hand it to validation, which refuses it, where `??` would default it.

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
const invalidCwd = { errno: ProcessErrno.INVAL, message: "invalid process cwd" }

function supervisor(): ProcessSupervisor {
  const owned = new ProcessSupervisor({
    registry: new ExecutableRegistry(),
    launch: () => ({ terminate() {} }),
  })
  cleanups.push(() => owned.dispose())
  return owned
}

test("an omitted value takes the fallback; null and falsy values are kept", () => {
  expect(omittedOr(undefined, "/")).toBe("/")
  expect(omittedOr(null, "/")).toBeNull()
  expect(omittedOr(0, 7)).toBe(0)
  expect(omittedOr("", "/")).toBe("")
})

test("supervisor and worker roots refuse a null cwd and default an omitted one", () => {
  const owner = supervisor()
  expect(owner.cwd(owner.createRoot())).toBe(ROOT_PROCESS_CWD)
  // @ts-expect-error an untyped host caller can pass null
  expect(() => owner.createRoot({ cwd: null })).toThrow(expect.objectContaining(invalidCwd))
  expect(createWorkerProcessTransport().cwd).toBe(ROOT_PROCESS_CWD)
  // @ts-expect-error an untyped host caller can pass null
  expect(() => createWorkerProcessTransport({ cwd: null })).toThrow(
    expect.objectContaining(invalidCwd),
  )
})

test("an externally executed browser root refuses a null cwd", () => {
  const owner = supervisor()
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities: owner.table.identities,
    table: owner.table,
    registry: new ExecutableRegistry(),
    filesystem: {
      serveKernelEndpoints: () => Promise.resolve(),
      initProcessCwd: noRootRecord,
      connect(): never {
        throw new Error("cwd must not connect to a filesystem")
      },
      revoke: revokeFilesystem,
      reap: revokeFilesystem,
      async quiesce() {},
    },
    launch: () => ({ terminate() {} }),
  })
  cleanups.push(() => void broker.dispose())
  // @ts-expect-error an untyped host caller can pass null
  expect(() => broker.reserveRoot({ cwd: null })).toThrow(expect.objectContaining(invalidCwd))
})

test("memory groups refuse null member pages and default omitted ones to the maximum", () => {
  // @ts-expect-error an untyped host caller can pass null
  expect(() => new MemoryGroups({ memberPages: null })).toThrow(
    new RangeError("memory group memberPages must be a positive integer"),
  )
  expect(new MemoryGroups({ maximumPages: 64 }).policy.memberPages).toBe(64)
})
