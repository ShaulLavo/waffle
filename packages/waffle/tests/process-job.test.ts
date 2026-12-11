import { controlLoad } from "../proc/control.js"
import { findDirectoryJob } from "../proc/directory.js"
import { afterEach, expect, test } from "bun:test"
import { ProcessABI } from "../proc/abi.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { TestVfs as MemFS } from "./vfs-test-fs.js"
import { ProcessErrno, ProcessError, type ProcessHandle, type SpawnRequest } from "../proc/types.js"
import { ownedSupervisor, type OwnedSupervisor } from "./support/owned-supervisor.ts"

/** Every owned supervisor a test makes is disposed after it, even when a spawn or check fails. */
const owners: OwnedSupervisor[] = []
afterEach(() => {
  for (const owned of owners.splice(0)) owned.dispose()
})
function trackedOwner(options: Parameters<typeof ownedSupervisor>[0]): OwnedSupervisor {
  const owned = ownedSupervisor(options)
  owners.push(owned)
  return owned
}

const request = (job = 0): SpawnRequest => ({
  executable: "controlled",
  argv: [],
  env: {},
  cwd: "/",
  job,
  fds: [],
})
function controlledRegistry() {
  const registry = new ExecutableRegistry()
  registry.register("controlled", {
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    adapter: "preview1",
  })
  return registry
}
/** A launched child that neither starts nor exits until the test says so. */
const idle = (): ProcessHandle => ({ terminate() {} })

/** A shell root with a leader in a new job and the leader's child in that job. */
async function fixture(wait?: (milliseconds: number, word: Int32Array, expected: number) => void) {
  const owned = trackedOwner({ registry: controlledRegistry(), launch: idle })
  const { supervisor, root: shell } = owned
  const descriptors = supervisor.get(shell)!.image.descriptors
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 })
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const abi = new ProcessABI({
    processIdentity: supervisor.get(shell)!.processIdentity,
    memory,
    descriptors,
    fs: new MemFS(),
    pid: shell,
    service: supervisor,
    signals: supervisor.get(shell)!,
    wake,
    wait:
      wait ??
      (() => {
        throw new Error("nonblocking observation slept")
      }),
  })
  const leader = await owned.spawn(request())
  const job = supervisor.jobOf(leader),
    child = await owned.spawn(request(job), leader)
  const sub = () => {
    const view = new DataView(memory.buffer)
    view.setUint32(256, 4, true)
    view.setUint32(260, job, true)
    view.setBigUint64(264, 77n, true)
  }
  sub()
  return { ...owned, shell, memory, wake, abi, leader, job, child, sub }
}

test("job wait retains the leader outcome after direct reap and waits for descendants' released capabilities", async () => {
  const f = await fixture()
  try {
    f.supervisor.exit(f.leader, 23)
    f.supervisor.reap(f.shell, f.leader)
    expect(f.abi.imports.wait_job!(f.job, 1, 64)).toBe(-6)
    expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(0)
    f.supervisor.registerRevocation(f.child, () => {
      expect(f.abi.imports.wait_job!(f.job, 1, 64)).toBe(-6)
      expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(0)
    })
    f.supervisor.get(f.child)!.image.descriptors.open(
      {
        kind: "terminal",
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: true, writable: false, hangup: true }),
        close() {
          expect(f.abi.imports.wait_job!(f.job, 1, 64)).toBe(-6)
        },
      },
      0n,
      0n,
    )
    f.supervisor.kill(f.child, 9)
    expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(1)
    expect(f.abi.imports.wait_job!(f.job, 0, 64)).toBe(0)
    expect(new DataView(f.memory.buffer).getInt32(68, true)).toBe(23)
    expect(f.supervisor.get(f.child)).toBeUndefined()
    expect(f.abi.imports.wait_job!(f.job, 1, 64)).toBe(-12)
    expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(-12)
  } finally {
    f.dispose()
  }
})

test("blocking wait captures publication before sleeping and reacquires grown memory", async () => {
  let calls = 0
  const f: Awaited<ReturnType<typeof fixture>> = await fixture((_milliseconds, word, expected) => {
    expect(controlLoad(word, 0)).toBe(expected)
    calls++
    f.memory.grow(1)
    f.supervisor.exit(f.leader, 0)
    f.supervisor.exit(f.child, 42)
    expect(controlLoad(word, 0)).not.toBe(expected)
  })
  try {
    expect(f.abi.imports.wait_job!(f.job, 0, 64)).toBe(0)
    expect(calls).toBe(1)
    expect(new DataView(f.memory.buffer).getInt32(68, true)).toBe(0)
  } finally {
    f.dispose()
  }
})

test("job authority follows retained owner ancestors, not unrelated members or siblings", async () => {
  const f = await fixture()
  try {
    const separate = await f.spawn(request(-1), f.child)
    const separateJob = f.supervisor.jobOf(separate)
    expect(f.supervisor.jobEmpty(f.shell, separateJob)).toBe(false)
    expect(() => f.supervisor.jobEmpty(f.leader, f.job)).toThrow("owner chain")
    const sibling = await f.spawn(request(-1))
    expect(() => f.supervisor.jobEmpty(sibling, separateJob)).toThrow("owner chain")
    f.supervisor.exit(f.child, 0)
    f.supervisor.reap(f.leader, f.child)
    f.supervisor.exit(f.leader, 0)
    f.supervisor.reap(f.shell, f.leader)
    f.supervisor.exit(separate, 4)
    expect(f.supervisor.waitJob(f.shell, separateJob)?.status).toBe(4)
    expect(f.supervisor.waitJob(f.shell, f.job)?.status).toBe(0)
    expect(f.supervisor.get(sibling)!.result).toBeNull()
  } finally {
    f.dispose()
  }
})

test("unknown jobs, invalid flags and output faults do not consume completed jobs", async () => {
  const f = await fixture()
  try {
    expect(f.abi.imports.wait_job!(999999, 1, 64)).toBe(-71)
    expect(f.abi.imports.wait_job!(f.job, 3, 64)).toBe(-28)
    f.supervisor.exit(f.leader, 0)
    f.supervisor.exit(f.child, 0)
    expect(f.abi.imports.wait_job!(f.job, 1, 65535)).toBe(-21)
    expect(f.abi.imports.wait_job!(f.job, 1, 64)).toBe(0)
  } finally {
    f.dispose()
  }
})

test("completed jobs cannot be reopened and individual reap preserves job completion", async () => {
  const f = await fixture()
  try {
    f.supervisor.exit(f.leader, 3)
    f.supervisor.exit(f.child, 0)
    expect(f.supervisor.get(f.child)).toBeUndefined()
    f.supervisor.reap(f.shell, f.leader)
    // The job's directory row is still there, so the owner refuses the join because the job
    // completed, not because the row was collected.
    expect(findDirectoryJob(f.transport(f.shell).directory, f.job)).toBeDefined()
    const refused = await f.spawn(request(f.job)).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(refused).toBeInstanceOf(ProcessError)
    expect((refused as ProcessError).errno).toBe(ProcessErrno.CHILD)
    expect(f.supervisor.waitJob(f.shell, f.job)?.status).toBe(3)
  } finally {
    f.dispose()
  }
})

test("process and job confirmation await filesystem fences before individual reap", async () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const owned = trackedOwner({
    registry: controlledRegistry(),
    launch: idle,
    quiesce: () => pending,
  })
  const { supervisor, root: shell } = owned
  const leader = await owned.spawn(request())
  const job = supervisor.jobOf(leader),
    wake = new Int32Array(new SharedArrayBuffer(4))
  const unregister = supervisor.registerJobWake(shell, job, wake)
  try {
    let confirmed = false
    const exit = supervisor.waitForExit(shell, leader).then((result) => {
      confirmed = true
      return result
    })
    supervisor.exit(leader, 7)
    expect(supervisor.wait(shell, leader)).toBeNull()
    expect(() => supervisor.reap(shell, leader)).toThrow("has not exited")
    expect(supervisor.jobEmpty(shell, job)).toBe(false)
    expect(controlLoad(wake, 0)).toBe(0)
    await Promise.resolve()
    expect(confirmed).toBe(false)
    release()
    await pending
    await Promise.resolve()
    expect((await exit).status).toBe(7)
    expect(supervisor.wait(shell, leader)?.status).toBe(7)
    expect(() => supervisor.wait(shell, leader)).toThrow("not a child")
    expect(controlLoad(wake, 0)).toBe(1)
    expect(supervisor.waitJob(shell, job)?.status).toBe(7)
  } finally {
    unregister()
    owned.dispose()
  }
})

test("completion racing registration is immediately ready and does not sleep", async () => {
  const f = await fixture()
  const register = f.supervisor.registerJobWake.bind(f.supervisor)
  f.supervisor.registerJobWake = (caller, job, wake) => {
    f.supervisor.exit(f.leader, 11)
    f.supervisor.exit(f.child, 0)
    return register(caller, job, wake)
  }
  try {
    expect(f.abi.imports.poll!(256, 1, -1, 512)).toBe(1)
    expect(f.abi.imports.wait_job!(f.job, 0, 64)).toBe(0)
    expect(new DataView(f.memory.buffer).getInt32(68, true)).toBe(11)
  } finally {
    f.dispose()
  }
})

test("handled signal interrupts blocking job wait without consuming delivery or job", async () => {
  const f = await fixture()
  try {
    expect(f.abi.imports.signal!(2, 2)).toBe(0)
    f.supervisor.kill(f.shell, 2)
    expect(f.abi.imports.wait_job!(f.job, 0, 64)).toBe(-27)
    expect(f.abi.imports.interrupted!()).toBe(2)
    expect(f.abi.imports.wait_job!(f.job, 1, 64)).toBe(-6)
    f.supervisor.exit(f.leader, 0)
    f.supervisor.exit(f.child, 0)
    expect(f.abi.imports.wait_job!(f.job, 0, 64)).toBe(0)
  } finally {
    f.dispose()
  }
})

test("disposal clears job metadata retained after all individual process records were reaped", async () => {
  const f = await fixture()
  f.supervisor.exit(f.leader, 0)
  f.supervisor.exit(f.child, 0)
  expect(f.supervisor.get(f.child)).toBeUndefined()
  f.supervisor.reap(f.shell, f.leader)
  expect(f.supervisor.job(f.job)).toBeDefined()
  f.supervisor.dispose()
  expect(f.supervisor.job(f.job)).toBeUndefined()
  f.dispose()
})

test("safe exit confirmation does not wait for physical worker termination", async () => {
  let releaseFence!: () => void,
    releaseTermination!: () => void,
    terminateCalls = 0
  const fence = new Promise<void>((resolve) => {
    releaseFence = resolve
  })
  const terminated = new Promise<void>((resolve) => {
    releaseTermination = resolve
  })
  const owned = trackedOwner({
    registry: controlledRegistry(),
    quiesce: () => fence,
    launch: () => ({
      terminate() {
        terminateCalls++
        return terminated
      },
    }),
  })
  const { supervisor, root: shell } = owned
  const leader = await owned.spawn(request())
  const job = supervisor.jobOf(leader)
  try {
    await supervisor.start(leader)
    supervisor.kill(leader, 9)
    expect(terminateCalls).toBe(0)
    expect(supervisor.wait(shell, leader)).toBeNull()
    releaseFence()
    await fence
    await Promise.resolve()
    expect(terminateCalls).toBe(1)
    expect(supervisor.wait(shell, leader)?.status).toBe(137)
    expect(supervisor.waitJob(shell, job)?.status).toBe(137)
  } finally {
    releaseFence()
    releaseTermination()
    owned.dispose()
    await terminated
  }
})

test("a launch resolving during quiescence retains its revoked handle until the fence passes", async () => {
  let releaseFence!: () => void, finishLaunch!: (handle: { terminate(): void }) => void
  let enteredLaunch!: () => void,
    terminated = 0
  const entered = new Promise<void>((resolve) => {
    enteredLaunch = resolve
  })
  const fence = new Promise<void>((resolve) => {
    releaseFence = resolve
  })
  const launching = new Promise<{ terminate(): void }>((resolve) => {
    finishLaunch = resolve
  })
  const owned = trackedOwner({
    registry: controlledRegistry(),
    quiesce: () => fence,
    launch() {
      enteredLaunch()
      return launching
    },
  })
  const { supervisor, root: shell } = owned
  const leader = await owned.spawn(request())
  try {
    // The broker already started the leader; this is the same start.
    const starting = supervisor.start(leader)
    await entered
    supervisor.kill(leader, 9)
    const handle = {
      terminate() {
        terminated++
      },
    }
    finishLaunch(handle)
    await starting
    expect(terminated).toBe(0)
    expect(supervisor.get(leader)!.revoked).toBe(true)
    expect(supervisor.get(leader)!.image.handle).toBe(handle)
    expect(supervisor.wait(shell, leader)).toBeNull()
    releaseFence()
    await fence
    await Promise.resolve()
    expect(terminated).toBe(1)
    expect(supervisor.get(leader)!.image.handle).toBeUndefined()
    expect(supervisor.wait(shell, leader)?.status).toBe(137)
  } finally {
    releaseFence()
    owned.dispose()
  }
})

test("Bun-like nested spawns join job_of(0), and shell kill_job/wait_job collect inherited orphans", async () => {
  const owned = trackedOwner({ registry: controlledRegistry(), launch: idle })
  const { supervisor, root: shell } = owned
  const memory = new WebAssembly.Memory({ initial: 1 })
  const abiFor = (pid: number) =>
    new ProcessABI({
      processIdentity: supervisor.get(pid)!.processIdentity,
      memory,
      descriptors: supervisor.get(pid)!.image.descriptors,
      fs: new MemFS(),
      pid,
      service: supervisor,
      signals: supervisor.get(pid)!,
    })
  const shellABI = abiFor(shell)
  try {
    const bun = await owned.spawn(request(0)),
      bunABI = abiFor(bun)
    const job = bunABI.imports.job_of!(0)
    expect(job).toBe(supervisor.jobOf(bun))
    expect(job).not.toBe(shellABI.imports.job_of!(0))
    const child = await owned.spawn(request(job), bun),
      childABI = abiFor(child)
    expect(childABI.imports.job_of!(0)).toBe(job)
    const grandchild = await owned.spawn(request(childABI.imports.job_of!(0)), child)
    const detached = await owned.spawn(request(0), bun)
    expect(supervisor.jobOf(detached)).not.toBe(job)
    // The leader may exit and be collected before its descendants. The shell's owner
    // chain and the leader's result must remain available until the whole job is safe.
    supervisor.exit(bun, 7)
    supervisor.reap(shell, bun)
    expect(shellABI.imports.wait_job!(job, 1, 64)).toBe(-6)
    const exits = new Map<number, number | null>()
    const stop = supervisor.onChildExit((event) => {
      exits.set(event.pid, event.result.status)
    })
    expect(shellABI.imports.kill_job!(job, 9)).toBe(0)
    stop()
    expect(exits.get(child)).toBe(137)
    expect(exits.get(grandchild)).toBe(137)
    expect(supervisor.get(child)).toBeUndefined()
    expect(supervisor.get(grandchild)).toBeUndefined()
    expect(supervisor.get(detached)!.result).toBeNull()
    expect(shellABI.imports.wait_job!(job, 1, 64)).toBe(0)
    expect(new DataView(memory.buffer).getInt32(68, true)).toBe(7)
    expect(supervisor.get(child)).toBeUndefined()
    expect(supervisor.get(grandchild)).toBeUndefined()
    expect(supervisor.job(job)).toBeUndefined()
  } finally {
    owned.dispose()
  }
})

for (const failed of ["leader", "member"] as const)
  test(`${failed} startup failure keeps the cached leader result and member cleanup fence`, async () => {
    const f = await fixture()
    try {
      // Both are direct children so their individual typed outcomes remain collectable.
      const member = await f.spawn(request(f.job))
      f.supervisor.exit(f.child, 0)
      if (failed === "leader") f.supervisor.failStart(f.leader, { code: "ENOENT" })
      else {
        f.supervisor.started(f.leader)
        f.supervisor.exit(f.leader, 127)
      }
      expect(f.abi.imports.start_status!(f.leader)).toBe(failed === "leader" ? 44 : 0)
      expect(f.abi.imports.waitid!(1, f.leader, 5, 64)).toBe(0)
      const view = new DataView(f.memory.buffer)
      expect([view.getInt32(68, true), view.getInt32(72, true)]).toEqual([1, 127])
      expect(f.abi.imports.wait_job!(f.job, 1, 96)).toBe(-6)
      if (failed === "member") f.supervisor.failStart(member, { code: "EACCES" })
      else {
        f.supervisor.started(member)
        f.supervisor.exit(member, 126)
      }
      expect(f.abi.imports.start_status!(member)).toBe(failed === "member" ? 2 : 0)
      expect(f.abi.imports.waitid!(1, member, 5, 64)).toBe(0)
      expect([view.getInt32(68, true), view.getInt32(72, true)]).toEqual([1, 126])
      expect(f.abi.imports.wait_job!(f.job, 1, 80)).toBe(0)
      expect([view.getUint32(80, true), view.getInt32(84, true)]).toEqual(
        failed === "leader" ? [2, 44] : [0, 127],
      )
      expect(f.abi.imports.wait_job!(f.job, 1, 80)).toBe(-12)
    } finally {
      f.dispose()
    }
  })
