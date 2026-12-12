import { afterEach, expect, test } from "bun:test"
import linux from "./fixtures/linux-proc-system.json"
import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type RuntimeReservations,
} from "../memory/reservations.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { ProcfsDriver } from "../vfs/procfs.js"
import type { ProcfsProcessSnapshot } from "../vfs/procfs-files.js"
import type { ProcfsSystem } from "../vfs/procfs-system.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { PID_MAX as KERNEL_PID_MAX } from "../proc/identity.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

// `/proc`'s machine-wide files follow Linux's `fs/proc/{uptime,loadavg,stat,meminfo}.c`. The
// sample in `fixtures/linux-proc-system.json` is a real Linux machine's files, with the capture
// recorded beside them.

const BOOT_EPOCH_MS = 1_796_560_666_250
/** 12.3456 s since boot: `uptime` prints 12.34, and each CPU has idled 1234 ticks. */
const UPTIME_MS = 12_345.6
const CPUS = 2
const MEMORY_BYTES = 3 * 2 ** 30
const PID_MAX = 2 ** 31 - 1
const SYSTEM: ProcfsSystem = {
  clock: { sinceBoot: () => UPTIME_MS, bootEpochMs: BOOT_EPOCH_MS },
  cpus: CPUS,
  memoryBytes: MEMORY_BYTES,
  pidMax: PID_MAX,
  release: "0.0.0",
}
const decoder = new TextDecoder()
const cleanup: (() => unknown)[] = []

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

function process(pid: number, state: ProcfsProcessSnapshot["state"]): ProcfsProcessSnapshot {
  return {
    pid,
    tids: [pid],
    ppid: 1,
    pgid: 1,
    sid: 1,
    state,
    zombie: state === "Z",
    uid: 0,
    gid: 0,
    image: 1n,
    comm: new Uint8Array(0),
    cmdline: new Uint8Array(0),
    started: 0,
    memoryPages: 0,
    userTicks: 0,
    childTicks: 0,
    terminal: undefined,
    fds: [],
  }
}

/**
 * `/proc` over three processes, one running, one sleeping and one a zombie, on `SYSTEM`. The
 * kernel's last pid is 0: it has staged no context, so the listed pids alone name the last one.
 */
async function machine(ticks = Array<number>(CPUS).fill(0)) {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const processes = [process(1, "R"), process(5, "S"), process(9, "Z")]
  const driver = new ProcfsDriver(
    {
      listPids: () => processes.map((proc) => proc.pid),
      selfPid: () => 1,
      getProcess: (pid) => processes.find((proc) => proc.pid === pid),
      lastPid: () => 0,
      setComm: () => {
        throw new Error("unexpected comm write")
      },
      cpuTicks: () => ticks,
      loadAverages: () => "0.00 0.00 0.00",
      taskCounts: () => ({
        running: processes.filter((task) => task.state === "R").length,
        tasks: processes.length,
      }),
    },
    { system: SYSTEM },
  )
  await engine.mount({ at: "/proc", driver, createMountPoint: true })
  const open = async (path: string, access: "read" | "write" = "read") => {
    const file = await engine.openPath(encodeBytePath(path), { access }, ROOT_CALLER)
    cleanup.push(() => file.close())
    return file
  }
  const text = async (path: string) => {
    const file = await open(path)
    const chunks: Uint8Array[] = []
    for (;;) {
      const buffer = new Uint8Array(4096)
      const read = await file.read(buffer)
      if (read === 0) break
      chunks.push(buffer.subarray(0, read))
    }
    return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("")
  }
  return { engine, driver, processes, open, text }
}

const UPTIME = /^\d+\.\d{2} \d+\.\d{2}\n$/
const LOADAVG = /^\d+\.\d{2} \d+\.\d{2} \d+\.\d{2} \d+\/\d+ \d+\n$/

/** Each line's first word, with every `cpuN` past `cpu0` and the `intr` line left out. */
function statLabels(stat: string): string[] {
  return stat
    .trimEnd()
    .split("\n")
    .map((line) => line.split(" ")[0]!)
    .filter((label) => label !== "intr" && !/^cpu[1-9]/.test(label))
}

const words = (line: string) => line.trim().split(/\s+/)

/** A `meminfo` line as Linux's `show_val_kb` prints it: a 16-wide label and an 8-wide value. */
const meminfoLine = (label: string, bytes: number) =>
  `${label}:`.padEnd(16) + String(bytes / 1024).padStart(8) + " kB"

test("uptime, loadavg, stat and cpuinfo have Linux's layouts, from the kernel clock and the process list", async () => {
  const m = await machine()
  const uptime = await m.text("/proc/uptime")
  expect(linux.uptime).toMatch(UPTIME)
  expect(uptime).toMatch(UPTIME)
  // Every CPU has been idle since boot: the idle time is the uptime times the CPU count.
  expect(uptime).toBe("12.34 24.69\n")

  const loadavg = await m.text("/proc/loadavg")
  expect(linux.loadavg).toMatch(LOADAVG)
  // One of three listed processes runs; the zombie counts as a task, as on Linux until reap.
  expect(loadavg).toBe("0.00 0.00 0.00 1/3 9\n")

  const stat = await m.text("/proc/stat")
  expect(statLabels(stat)).toEqual(statLabels(linux.stat))
  const [sampleCpu, sampleCpu0] = linux.stat.split("\n")
  const lines = stat.split("\n")
  for (const line of lines.slice(0, 1 + CPUS))
    expect(words(line)).toHaveLength(words(sampleCpu!).length)
  expect(words(lines[1]!)).toHaveLength(words(sampleCpu0!).length)
  const softirq = (text: string) => text.split("\n").find((line) => line.startsWith("softirq "))!
  expect(words(softirq(stat))).toHaveLength(words(softirq(linux.stat)).length)
  expect(stat).toBe(
    "cpu  0 0 0 2468 0 0 0 0 0 0\n" +
      "cpu0 0 0 0 1234 0 0 0 0 0 0\n" +
      "cpu1 0 0 0 1234 0 0 0 0 0 0\n" +
      "intr 0\n" +
      "ctxt 0\n" +
      `btime ${Math.floor(BOOT_EPOCH_MS / 1000)}\n` +
      "processes 9\n" +
      "procs_running 1\n" +
      "procs_blocked 0\n" +
      "softirq 0 0 0 0 0 0 0 0 0 0 0\n",
  )

  const cpuinfo = await m.text("/proc/cpuinfo")
  expect(cpuinfo.startsWith(linux.cpuinfo)).toBe(true)
  expect(cpuinfo).toBe("processor\t: 0\n\nprocessor\t: 1\n\n")
})

test("uptime and stat subtract active ticks without retracting idle on a delayed report", async () => {
  const ticks = [37, 18]
  const m = await machine(ticks)
  expect(await m.text("/proc/uptime")).toBe("12.34 24.14\n")
  expect((await m.text("/proc/stat")).split("\n").slice(0, 3)).toEqual([
    "cpu  55 0 0 2413 0 0 0 0 0 0",
    "cpu0 37 0 0 1197 0 0 0 0 0 0",
    "cpu1 18 0 0 1216 0 0 0 0 0 0",
  ])
  ticks[0] = 4000
  expect(await m.text("/proc/stat")).toStartWith("cpu  4018 0 0 2413 ")
  expect(await m.text("/proc/uptime")).toBe("12.34 24.14\n")
})

test("a listed pid stays the last pid after its row is reaped, before the kernel stages its context", async () => {
  const m = await machine()
  expect(await m.text("/proc/loadavg")).toBe("0.00 0.00 0.00 1/3 9\n")
  m.processes.pop()
  expect(await m.text("/proc/loadavg")).toBe("0.00 0.00 0.00 1/2 9\n")
  expect(await m.text("/proc/stat")).toContain("\nprocesses 9\n")
})

test("meminfo reports the budget as total, free and available, in Linux's columns and order", async () => {
  const m = await machine()
  const meminfo = await m.text("/proc/meminfo")
  const lines = meminfo.trimEnd().split("\n")
  const sample = linux.meminfo.trimEnd().split("\n")
  const label = (line: string) => line.slice(0, line.indexOf(":"))
  // Each field Waffle prints is one of Linux's, in Linux's order, with its value in the same column.
  const sampleLabels = sample.map(label)
  const positions = lines.map((line) => sampleLabels.indexOf(label(line)))
  expect(positions).not.toContain(-1)
  expect(positions).toEqual(positions.toSorted((a, b) => a - b))
  for (const line of lines) expect(line).toHaveLength(sample[0]!.length)
  expect(lines.slice(0, 3)).toEqual(
    ["MemTotal", "MemFree", "MemAvailable"].map((label) => meminfoLine(label, MEMORY_BYTES)),
  )
  for (const line of lines.slice(3)) expect(line).toEndWith(" 0 kB")
})

test("the machine-wide entries have Linux's modes, seeks and links, and stay read-only", async () => {
  const m = await machine()
  const pidMax = await m.text("/proc/sys/kernel/pid_max")
  expect(linux.pid_max).toMatch(/^\d+\n$/)
  expect(pidMax).toBe(`${PID_MAX}\n`)
  expect(await m.text("/proc/sys/kernel/osrelease")).toBe("0.0.0\n")
  const modes: Record<string, number> = {
    "/proc/uptime": 0o444,
    "/proc/loadavg": 0o444,
    "/proc/stat": 0o444,
    "/proc/meminfo": 0o444,
    "/proc/cpuinfo": 0o444,
    "/proc/sys": 0o555,
    "/proc/sys/kernel": 0o555,
    "/proc/sys/kernel/osrelease": 0o444,
    "/proc/sys/kernel/pid_max": 0o644,
  }
  for (const [path, mode] of Object.entries(modes)) {
    const stat = await m.engine.statPath(encodeBytePath(path), { caller: ROOT_CALLER })
    const { uid, size, nlink, mtimeNs } = stat
    // Every `/proc` entry is timestamped with the boot on the kernel clock. Linux's sysctl
    // directories keep one link, like its files.
    expect({ path, mode: stat.mode, uid, size, nlink, mtimeNs }).toEqual({
      path,
      mode,
      uid: 0,
      size: 0n,
      nlink: 1n,
      mtimeNs: BigInt(BOOT_EPOCH_MS) * 1_000_000n,
    })
  }
  // `proc_create_single` files are `seq_file`s; sysctl files seek from their size of 0.
  for (const name of ["uptime", "loadavg", "stat", "meminfo", "cpuinfo"]) {
    const file = await m.open(`/proc/${name}`)
    await expect(file.seek(0n, "end")).rejects.toMatchObject({ errno: Errno.EINVAL })
  }
  for (const name of ["pid_max", "osrelease"]) {
    expect(await (await m.open(`/proc/sys/kernel/${name}`)).seek(0n, "end")).toBe(0n)
  }
  // Linux lets root write `pid_max`; Waffle keeps it read-only.
  await expect(m.open("/proc/sys/kernel/pid_max", "write")).rejects.toMatchObject({
    errno: Errno.EROFS,
  })
  await expect(
    m.engine.readlinkPath(encodeBytePath("/proc/uptime"), ROOT_CALLER),
  ).rejects.toMatchObject({ errno: Errno.EINVAL })
  // `..` from `/proc/sys/kernel` is `/proc/sys`, and from there `/proc`.
  const sys = await m.driver.lookup(ROOT_CALLER, m.driver.rootInode, encodeBytePath("sys"))
  const kernel = await m.driver.lookup(ROOT_CALLER, sys!.inode.ino, encodeBytePath("kernel"))
  expect(await m.driver.getDirectoryParent(kernel!.inode.ino)).toEqual({
    parent: sys!.inode.ino,
    name: encodeBytePath("kernel"),
  })
  expect(await m.driver.getDirectoryParent(sys!.inode.ino)).toEqual({
    parent: m.driver.rootInode,
    name: encodeBytePath("sys"),
  })
})

/** The names a directory lists, through the kernel's `lookup` request. */
async function listing(call: Awaited<ReturnType<typeof procfsKernelHost>>["call"], path: string) {
  const listed = await call({ type: "lookup", path })
  if (!listed.ok) throw new Error(listed.message)
  return Array.from((listed.result as { children: Map<string, unknown> }).children.keys())
}

test("the kernel's /proc lists the machine-wide entries and counts time on the clock that stamps start times", async () => {
  const memoryBytes = 6 * 2 ** 30
  const { call, table } = await procfsKernelHost(cleanup, memoryBytes)
  table.createProcess({
    context: 1,
    task: { taskPid: 1 },
    caller: { ...ROOT_CALLER, contextKey: 1 },
    image: requestedImage("/bin/sh", ["sh"]),
  })
  await mapProcRows(call, 1)
  const text = kernelText(call)
  expect(await listing(call, "/proc")).toEqual(
    expect.arrayContaining(["1", "cpuinfo", "loadavg", "meminfo", "self", "stat", "sys", "uptime"]),
  )
  expect(await listing(call, "/proc/sys")).toEqual(["kernel"])
  expect(await listing(call, "/proc/sys/kernel")).toEqual(["osrelease", "pid_max"])
  expect((await text("/proc/meminfo")).split("\n")[0]).toBe(meminfoLine("MemTotal", memoryBytes))
  expect(await text("/proc/sys/kernel/pid_max")).toBe(`${KERNEL_PID_MAX}\n`)
  expect(await text("/proc/sys/kernel/osrelease")).toBe("6.12.0\n")
  const cpus = Array.from({ length: navigator.hardwareConcurrency }, (_, cpu) => cpu)
  expect(await text("/proc/cpuinfo")).toBe(cpus.map((cpu) => `processor\t: ${cpu}\n\n`).join(""))
  // Boot is the kernel clock's origin, and a process's start comes before the uptime read after it.
  const stat = await text("/proc/stat")
  expect(Array.from(stat.matchAll(/^cpu[0-9]+/gm), (match) => match[0])).toEqual(
    cpus.map((cpu) => `cpu${cpu}`),
  )
  expect(stat).toContain(`\nbtime ${Math.floor(performance.timeOrigin / 1000)}\n`)
  const own = await text("/proc/1/stat")
  const startTicks = Number(own.slice(own.lastIndexOf(") ") + 2).split(" ")[19])
  const uptimeTicks = Math.round(Number((await text("/proc/uptime")).split(" ")[0]) * 100)
  expect(startTicks).toBeLessThanOrEqual(uptimeTicks)
})

test("without a page budget, MemTotal is a wasm32 address space, and a budget that is not a byte count is refused", async () => {
  const { call } = await procfsKernelHost(cleanup)
  expect((await kernelText(call)("/proc/meminfo")).split("\n")[0]).toBe(
    meminfoLine("MemTotal", 2 ** 32),
  )
  const host = new VfsKernelWorkerHost()
  cleanup.push(() => host.handleRequest({ id: 0, type: "dispose" }))
  const { response } = await host.handleRequest({
    id: 1,
    type: "init",
    config: { mounts: [{ at: "/", type: "tmpfs" }], memoryBytes: 0 },
  })
  expect(response).toMatchObject({ ok: false, errno: Errno.EINVAL })
})

function memoryPlatform(budgetBytes: number | null) {
  if (budgetBytes === null) return declareSharedMemoryPlatform({ kind: "unbounded" })
  return declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
}

async function readMemTotal(reservations: RuntimeReservations) {
  const fs = new SharedFilesystem(
    { storage: "memory", worker: new URL("../browser/fs-worker.ts", import.meta.url) },
    undefined,
    reservations,
  )
  cleanup.push(() => fs.dispose())
  const meminfo = decoder.decode(await fs.readFile("/proc/meminfo"))
  return meminfo.split("\n")[0]
}

test("the page passes its declared memory budget, and /proc/meminfo reports it", async () => {
  const budgetBytes = 96 * 2 ** 20
  const platform = memoryPlatform(budgetBytes)
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  cleanup.push(() => reservations.dispose())
  expect(await readMemTotal(reservations)).toBe(meminfoLine("MemTotal", budgetBytes))
})

const smallBudget = 32 * 2 ** 20
const largeBudget = 6 * 2 ** 30

test("MemTotal uses the snapshot supplied by an external reservation adapter", async () => {
  const platform = memoryPlatform(null)
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  cleanup.push(() => reservations.dispose())
  const adapter = {
    ...reservations,
    snapshot: () => ({ ...reservations.snapshot(), budgetBytes: smallBudget }),
  }
  expect(await readMemTotal(adapter)).toBe(meminfoLine("MemTotal", smallBudget))
})

for (const [order, firstBudget, secondBudget] of [
  ["32 MiB then 6 GiB", smallBudget, largeBudget],
  ["32 MiB then unbounded", smallBudget, null],
  ["unbounded then 32 MiB", null, smallBudget],
] as const) {
  test(`MemTotal follows each handle when both open before filesystem startup (${order})`, async () => {
    const platform = memoryPlatform(firstBudget)
    const ledger = new SharedMemoryLedger(platform)
    const first = ledger.openRuntime(platform)
    cleanup.push(() => first.dispose())
    const second = ledger.openRuntime(memoryPlatform(secondBudget))
    cleanup.push(() => second.dispose())

    expect(first.snapshot().budgetBytes).toBe(secondBudget)
    expect([await readMemTotal(first), await readMemTotal(second)]).toEqual([
      meminfoLine("MemTotal", firstBudget ?? 2 ** 32),
      meminfoLine("MemTotal", secondBudget ?? 2 ** 32),
    ])
  })
}

test("reaping the highest pid leaves stat's processes and loadavg's last pid where they were", async () => {
  const ROOT = 1
  const TOP = 11
  const { call, table } = await procfsKernelHost(cleanup)
  const stage = (pid: number) =>
    table.createProcess({
      context: pid,
      task: { taskPid: pid },
      caller: { ...ROOT_CALLER, contextKey: pid },
      image: requestedImage("/bin/sh", ["sh"]),
    })
  stage(ROOT)
  stage(TOP)
  const rows = await mapProcRows(call, ROOT)
  const top = rows.add(TOP, TOP)
  const text = kernelText(call)
  const lastPid = async () => (await text("/proc/loadavg")).trimEnd().split(" ").slice(3)
  const processes = async () => /\nprocesses (\d+)\n/.exec(await text("/proc/stat"))?.[1]
  expect(await lastPid()).toEqual(["0/2", `${TOP}`])
  expect(await processes()).toBe(`${TOP}`)

  rows.exit(top)
  rows.reap(top)
  await table.exitProcess(TOP)
  // Linux's `last_pid` and `total_forks` only count up; a reap lowers neither.
  expect(await lastPid()).toEqual(["0/1", `${TOP}`])
  expect(await processes()).toBe(`${TOP}`)

  // A process that starts and exits between two reads still counts: the kernel staged its context.
  stage(TOP + 1)
  await table.exitProcess(TOP + 1)
  expect(await lastPid()).toEqual(["0/1", `${TOP + 1}`])

  // So does a fork child, which borrows its parent's table, and the exec successor it stages.
  const forkPid = TOP + 2
  const { incarnation } = table.requireProcess(ROOT)
  const fork = table.enterForkChild(ROOT, incarnation, forkPid, forkPid, 0)
  await table.stageContext({
    parentContextKey: fork.childContextKey,
    childContext: forkPid + 1,
    sameTask: true,
    includeCwd: false,
    port: 0,
  })
  await table.exitForkChild(fork.childContextKey, ForkExitMode.EXEC_COMMIT)
  await table.exitProcess(forkPid + 1)
  expect(await lastPid()).toEqual(["0/1", `${forkPid}`])
  expect(await processes()).toBe(`${forkPid}`)
})
