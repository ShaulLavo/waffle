import { dlopen, FFIType } from "bun:ffi"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import {
  BROWSER_TMPDIR_MAX_BYTES,
  checkBrowserTmpdir,
  scratchTemplate,
  SUITE_TMPDIR_LAYOUT,
} from "../testing/browser-tmpdir.ts"
import { ProcessHandle } from "../testing/pidfd.ts"

/** The prefix of the scratch this supervisor owns, which is also its suite's default TMPDIR. */
const SUPERVISOR_TMP_PREFIX = "wb-"
const PR_SET_CHILD_SUBREAPER = 36
const WNOHANG = 1
const libc = dlopen("libc.so.6", {
  prctl: {
    args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
  waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
})

function parentOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
  } catch {
    return -1
  }
}
function taskChildren(tid: string): string {
  try {
    return readFileSync(`/proc/self/task/${tid}/children`, "utf8").trim()
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  }
}
function children(): number[] {
  const pids = new Set<number>()
  for (const tid of readdirSync("/proc/self/task")) {
    const text = taskChildren(tid)
    for (const pid of text.split(/\s+/).filter(Boolean)) pids.add(Number(pid))
  }
  return Array.from(pids)
}
function killAdopted(pid: number): void {
  const handle = ProcessHandle.open(pid)
  if (!handle) return
  try {
    // A pidfd prevents PID reuse from turning cleanup into an unrelated-process kill.
    if (parentOf(pid) === process.pid) handle.signal(9)
  } finally {
    handle.close()
  }
}
async function retireChildren(): Promise<void> {
  const deadline = Date.now() + 5000
  while (true) {
    while (libc.symbols.waitpid(-1, null, WNOHANG) > 0) {
      /* Reap adopted children only after the suite is reaped. */
    }
    const owned = children()
    if (!owned.length) return
    for (const pid of owned) killAdopted(pid)
    if (Date.now() >= deadline) throw Error(`Browser descendants remain: ${owned.join(", ")}`)
    await Bun.sleep(10)
  }
}
function signalSuite(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error
  }
}

interface Stop {
  at: number | undefined
  reason: string
}
function requestStop(stopped: Stop, reason: string): void {
  if (stopped.at !== undefined) return
  stopped.at = Date.now()
  stopped.reason = reason
}

function monitorSuite(
  pid: number,
  command: readonly string[],
  parent: number,
  graceMs: number,
  stopped: Stop,
): ReturnType<typeof setInterval> {
  const started = Date.now()
  const budget = Number(process.env.WAFFLE_BROWSER_TIMEOUT ?? 600_000)
  let forwarded = false
  let expired = false
  return setInterval(() => {
    if (parentOf(process.pid) !== parent) requestStop(stopped, "its launcher exited")
    if (Date.now() - started >= budget) requestStop(stopped, `its ${budget} ms deadline passed`)
    if (stopped.at === undefined) return
    if (!forwarded) {
      forwarded = true
      // A runner only sees an anonymous SIGTERM, so name the sender and the reason here.
      console.error(
        `Browser supervisor sent SIGTERM after ${stopped.at - started} ms because ${stopped.reason}: ${command.join(" ")}`,
      )
      signalSuite(pid, "SIGTERM")
    }
    if (Date.now() - stopped.at < graceMs) return
    if (!expired) {
      expired = true
      console.error(`Browser suite outlived its ${graceMs} ms cleanup grace; killing it`)
    }
    signalSuite(pid, "SIGKILL")
  }, 20)
}

/** Subreaping catches even detached grandchildren whose parent exits before our first poll. */
async function supervise(command: string[], graceMs: number): Promise<number> {
  if (!command.length) throw Error("Missing browser suite command")
  if (libc.symbols.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0)
    throw Error("Cannot own detached browser descendants")
  const stopped: Stop = { at: undefined, reason: "" }
  const stop = (signal: NodeJS.Signals) => requestStop(stopped, `it received ${signal}`)
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  const parent = Number(process.env.WAFFLE_BROWSER_PARENT ?? process.ppid)
  const root = process.env.STORAGE_SCRATCH_ROOT ?? process.env.PROCESS_SCRATCH_ROOT
  // The suite's runners make their own browser TMPDIRs under our scratch, as deep as this layout.
  const template = scratchTemplate(SUPERVISOR_TMP_PREFIX, { layout: SUITE_TMPDIR_LAYOUT, root })
  mkdirSync(dirname(template), { recursive: true })
  let scratch: string | undefined
  let shm: string | undefined
  let retired = true
  let poll: ReturnType<typeof setInterval> | undefined
  try {
    scratch = mkdtempSync(template)
    shm = mkdtempSync("/dev/shm/wb-")
    // Keep the dispatcher's short browser TMPDIR separate from our owned scratch.
    const dispatcherTmp =
      process.env.TMPDIR &&
      process.env.TMPDIR === process.env.SCRATCH &&
      Buffer.byteLength(realpathSync(process.env.TMPDIR), "utf8") <= BROWSER_TMPDIR_MAX_BYTES
        ? process.env.TMPDIR
        : undefined
    if (!dispatcherTmp)
      await checkBrowserTmpdir(scratch, root, SUPERVISOR_TMP_PREFIX, SUITE_TMPDIR_LAYOUT)
    const child = Bun.spawn(command, {
      env: {
        ...process.env,
        TMPDIR: dispatcherTmp ?? scratch,
        STORAGE_SCRATCH_ROOT: scratch,
        PROCESS_SCRATCH_ROOT: scratch,
        GPU_SCRATCH_ROOT: scratch,
        WAFFLE_BROWSER_SHM_ROOT: shm,
      },
      detached: true,
      stdout: "inherit",
      stderr: "inherit",
    })
    retired = false
    poll = monitorSuite(child.pid, command, parent, graceMs, stopped)
    const code = await child.exited
    clearInterval(poll)
    await retireChildren()
    retired = true
    return stopped.at === undefined ? code : 1
  } finally {
    if (poll) clearInterval(poll)
    process.removeListener("SIGTERM", stop)
    process.removeListener("SIGINT", stop)
    if (retired) {
      if (scratch) rmSync(scratch, { recursive: true, force: true })
      if (shm) rmSync(shm, { recursive: true, force: true })
    } else console.error(`Retained browser scratch until descendants retire: ${scratch}, ${shm}`)
  }
}

const graceMs = Number(process.argv[2])
if (!Number.isFinite(graceMs) || graceMs <= 0)
  throw Error("Expected positive browser cleanup grace in milliseconds")
process.exitCode = await supervise(process.argv.slice(3), graceMs)
