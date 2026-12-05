import { dlopen, FFIType } from "bun:ffi";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;
const libc = dlopen("libc.so.6", {
  prctl: {
    args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
  waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  pidfd_open: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
  pidfd_send_signal: {
    args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32],
    returns: FFIType.i32,
  },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
});

function parentOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  } catch {
    return -1;
  }
}
/** The kernel's start time for `pid` (stat field 22), which a reused pid does not share. */
function startTimeOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

const SHM = "/dev/shm";
const SHM_ROOT_VARIABLE = "WAFFLE_BROWSER_SHM_ROOT";
/** `wb-<creator pid>-<creator start time>-`: a supervisor's shared scratch names its creator. */
const SHM_NAME = /^wb-(\d+)-(\d+)-/;

/** Every shared scratch a running process received from its supervisor. */
function shmRootsInUse(): Set<string> {
  const roots = new Set<string>();
  const prefix = `${SHM_ROOT_VARIABLE}=`;
  for (const pid of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
    let environ: string;
    try {
      environ = readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch {
      continue;
    }
    const entry = environ.split("\0").find((each) => each.startsWith(prefix));
    if (entry) roots.add(entry.slice(prefix.length));
  }
  return roots;
}

/**
 * A supervisor killed outright (an owner's SIGKILL under load, the OOM killer) never reaches its
 * cleanup, and nothing else knows its /dev/shm scratch. Each supervisor start reclaims ours whose
 * creator is gone and that no process still uses, so a kill cannot leak tmpfs for good.
 */
function reclaimOrphanedShm(): void {
  const uid = process.getuid?.();
  const orphans = readdirSync(SHM).filter((name) => {
    const creator = SHM_NAME.exec(name);
    return creator !== null && startTimeOf(Number(creator[1])) !== creator[2];
  });
  if (!orphans.length) return;
  const inUse = shmRootsInUse();
  for (const path of orphans.map((name) => join(SHM, name))) {
    if (inUse.has(path) || ownerOf(path) !== uid) continue;
    rmSync(path, { recursive: true, force: true });
  }
}

function ownerOf(path: string): number | undefined {
  try {
    return statSync(path).uid;
  } catch {
    return undefined;
  }
}

function taskChildren(tid: string): string {
  try {
    return readFileSync(`/proc/self/task/${tid}/children`, "utf8").trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}
function children(): number[] {
  const pids = new Set<number>();
  for (const tid of readdirSync("/proc/self/task")) {
    const text = taskChildren(tid);
    for (const pid of text.split(/\s+/).filter(Boolean)) pids.add(Number(pid));
  }
  return Array.from(pids);
}
function killAdopted(pid: number): void {
  const fd = libc.symbols.pidfd_open(pid, 0);
  if (fd < 0) return;
  try {
    // A pidfd prevents PID reuse from turning cleanup into an unrelated-process kill.
    if (parentOf(pid) === process.pid) libc.symbols.pidfd_send_signal(fd, 9, null, 0);
  } finally {
    libc.symbols.close(fd);
  }
}
async function retireChildren(): Promise<void> {
  const deadline = Date.now() + 5000;
  while (true) {
    while (libc.symbols.waitpid(-1, null, WNOHANG) > 0) {
      /* Reap adopted children only after the suite is reaped. */
    }
    const owned = children();
    if (!owned.length) return;
    for (const pid of owned) killAdopted(pid);
    if (Date.now() >= deadline) throw Error(`Browser descendants remain: ${owned.join(", ")}`);
    await Bun.sleep(10);
  }
}
function signalSuite(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

function monitorSuite(
  pid: number,
  parent: number,
  graceMs: number,
  stopped: { at: number | undefined },
): ReturnType<typeof setInterval> {
  const deadline = Date.now() + Number(process.env.WAFFLE_BROWSER_TIMEOUT ?? 600_000);
  let forwarded = false;
  let expired = false;
  return setInterval(() => {
    if (parentOf(process.pid) !== parent || Date.now() >= deadline) stopped.at ??= Date.now();
    if (stopped.at === undefined) return;
    if (!forwarded) {
      forwarded = true;
      signalSuite(pid, "SIGTERM");
    }
    if (Date.now() - stopped.at < graceMs) return;
    if (!expired) {
      expired = true;
      console.error(`Browser suite outlived its ${graceMs} ms cleanup grace; killing it`);
    }
    signalSuite(pid, "SIGKILL");
  }, 20);
}

/** Subreaping catches even detached grandchildren whose parent exits before our first poll. */
async function supervise(command: string[], graceMs: number): Promise<number> {
  if (!command.length) throw Error("Missing browser suite command");
  if (libc.symbols.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0)
    throw Error("Cannot own detached browser descendants");
  const stopped: { at: number | undefined } = { at: undefined };
  const stop = () => {
    stopped.at ??= Date.now();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const parent = Number(process.env.WAFFLE_BROWSER_PARENT ?? process.ppid);
  const root = process.env.STORAGE_SCRATCH_ROOT ?? process.env.PROCESS_SCRATCH_ROOT ?? tmpdir();
  mkdirSync(root, { recursive: true });
  let scratch: string | undefined;
  let shm: string | undefined;
  let retired = true;
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    scratch = mkdtempSync(join(root, "wb-"));
    reclaimOrphanedShm();
    shm = mkdtempSync(join(SHM, `wb-${process.pid}-${startTimeOf(process.pid)}-`));
    // Keep the dispatcher's short browser TMPDIR separate from our owned scratch.
    const dispatcherTmp =
      process.env.TMPDIR &&
      process.env.TMPDIR === process.env.SCRATCH &&
      Buffer.byteLength(realpathSync(process.env.TMPDIR), "utf8") <= 48
        ? process.env.TMPDIR
        : undefined;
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
    });
    retired = false;
    poll = monitorSuite(child.pid, parent, graceMs, stopped);
    const code = await child.exited;
    clearInterval(poll);
    await retireChildren();
    retired = true;
    return stopped.at === undefined ? code : 1;
  } finally {
    if (poll) clearInterval(poll);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    if (retired) {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      if (shm) rmSync(shm, { recursive: true, force: true });
    } else console.error(`Retained browser scratch until descendants retire: ${scratch}, ${shm}`);
  }
}

const graceMs = Number(process.argv[2]);
if (!Number.isFinite(graceMs) || graceMs <= 0)
  throw Error("Expected positive browser cleanup grace in milliseconds");
process.exitCode = await supervise(process.argv.slice(3), graceMs);
