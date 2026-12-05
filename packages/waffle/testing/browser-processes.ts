import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { ESRCH, ProcessHandle } from "./pidfd.js";

const TAG = "WAFFLE_BROWSER_PROCESS";
const SWITCH = "--waffle-browser-process";
/** How long `describeProcesses` waits for `ps` before abandoning it. */
const DESCRIBE_MS = 2000;

/** The launch options the tag goes into. */
type Taggable = { env?: Record<string, string | undefined>; args?: string[] };
type Engine = "chromium" | "firefox" | "webkit";

/** Processes that were sent a signal, held until `release()`. */
export interface Signalled {
  /** PIDs of the live processes that were signalled. */
  readonly pids: readonly number[];
  /** Signalled processes that have not exited, and any other live process left in the group. */
  remaining(): number[];
  release(): void;
}

/** The operating-system processes behind one launched browser. */
export interface BrowserProcessTree {
  /** True once the launch found the browser's process group. */
  readonly recorded: boolean;
  /** Why recording failed, when it did. The launch itself still succeeds. */
  readonly recordError?: unknown;
  /** Live processes in the browser's process group, for a listing. */
  members(): number[];
  /**
   * SIGKILLs the browser's processes. Throws without signalling when live processes remain in
   * the group but the browser can no longer be proven to own it, or when a signal fails.
   */
  kill(): Signalled;
  /** A process listing for a teardown diagnostic. */
  describe(pids: readonly number[]): Promise<string>;
}

/** A browser's first process: it leads the group, and its start time pins its identity. */
export interface BrowserLeader {
  readonly pid: number;
  readonly start: string;
}

interface Stat {
  readonly parent: number;
  readonly group: number;
  readonly zombie: boolean;
  /** Start time in clock ticks since boot: with the PID, it names one process. */
  readonly start: string;
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return undefined;
  }
}

/** `/proc/<pid>/stat` comes from the kernel's task record and never reads process memory. */
function stat(pid: number): Stat | undefined {
  const text = read(`/proc/${pid}/stat`);
  if (!text) return undefined;
  // Fields after the parenthesized command: state, ppid, pgrp, ... starttime is field 22.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return {
    parent: Number(fields[1]),
    group: Number(fields[2]),
    zombie: fields[0] === "Z",
    start: fields[19] ?? "",
  };
}

function processIds(): number[] {
  if (process.platform !== "linux") return [];
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number);
}

/** Live (not zombie) processes in `group`, by stat alone. */
export function liveInGroup(group: number): number[] {
  return processIds().filter((pid) => {
    const found = stat(pid);
    return found !== undefined && found.group === group && !found.zombie;
  });
}

/** This process's children, from every thread's list. */
function children(): number[] {
  if (process.platform !== "linux") return [];
  const pids = new Set<number>();
  for (const thread of readdirSync("/proc/self/task")) {
    const text = read(`/proc/self/task/${thread}/children`) ?? "";
    for (const pid of text.split(" ").filter(Boolean)) pids.add(Number(pid));
  }
  return Array.from(pids);
}

/**
 * Reading a tag reads the process's memory, which a stuck process can block. Only `record()`
 * reads tags, right after the launch resolved; teardown reads stat alone.
 */
function carries(pid: number, tag: string): boolean {
  if (read(`/proc/${pid}/environ`)?.split("\0").includes(`${TAG}=${tag}`)) return true;
  // Chromium rewrites its environ and its command line for its process title, so it carries the
  // tag as a switch, and its command line becomes one space-separated string.
  return read(`/proc/${pid}/cmdline`)?.split(/[\0 ]/).includes(`${SWITCH}=${tag}`) ?? false;
}

/** `pid` as a leader: a live process leading its own group. Reads stat alone. */
export function leaderAt(pid: number): BrowserLeader | undefined {
  const handle = ProcessHandle.open(pid);
  if (!handle) return undefined;
  try {
    const found = stat(pid);
    if (!found || found.zombie || found.group !== pid || !handle.alive()) return undefined;
    return { pid, start: found.start };
  } finally {
    handle.close();
  }
}

/** Our tagged child that leads its own group, read while a pidfd holds it. */
function launchedLeader(pid: number, tag: string): BrowserLeader | undefined {
  const handle = ProcessHandle.open(pid);
  if (!handle) return undefined;
  try {
    const found = stat(pid);
    if (!found || found.parent !== process.pid || found.group !== pid) return undefined;
    return carries(pid, tag) && handle.alive() ? { pid, start: found.start } : undefined;
  } finally {
    handle.close();
  }
}

/** Opens `leader` again: the same PID, start time and group, not yet reaped. */
function openLeader(leader: BrowserLeader): ProcessHandle | undefined {
  const handle = ProcessHandle.open(leader.pid);
  if (!handle) return undefined;
  const found = stat(leader.pid);
  if (found?.start === leader.start && found.group === leader.pid && handle.alive()) return handle;
  handle.close();
  return undefined;
}

/** A live member of `group`, held through a pidfd that was opened before its stat was read. */
function openMember(pid: number, group: number): ProcessHandle | undefined {
  const handle = ProcessHandle.open(pid);
  if (!handle) return undefined;
  const found = stat(pid);
  if (found?.group === group && !found.zombie && handle.alive()) return handle;
  handle.close();
  return undefined;
}

function closeAll(handles: readonly ProcessHandle[]): void {
  for (const handle of handles) handle.close();
}

/** True while `handle`'s process has neither exited nor become a zombie. */
function running(handle: ProcessHandle): boolean {
  const found = stat(handle.pid);
  return found !== undefined && !found.zombie && handle.alive();
}

class SignalledGroup implements Signalled {
  constructor(
    private readonly group: number,
    private readonly handles: readonly ProcessHandle[],
  ) {}
  get pids(): number[] {
    return this.handles.map((handle) => handle.pid);
  }
  remaining(): number[] {
    const left = new Set(this.handles.filter(running).map((handle) => handle.pid));
    for (const pid of liveInGroup(this.group)) left.add(pid);
    return Array.from(left);
  }
  release(): void {
    closeAll(this.handles);
  }
}

/**
 * The leader proves the group is the browser's: a group ID can be reused only after every
 * member has been reaped, the leader included, so while the leader (even as a zombie) is held,
 * every process read in its group belongs to the browser. The leader is checked again after the
 * other members are read. A zombie leader is released, not signalled.
 */
function provenGroup(leader: BrowserLeader): ProcessHandle[] | undefined {
  const anchor = openLeader(leader);
  if (!anchor) return undefined;
  const others = processIds()
    .filter((pid) => pid !== leader.pid)
    .map((pid) => openMember(pid, leader.pid))
    .filter((handle): handle is ProcessHandle => handle !== undefined);
  const found = stat(leader.pid);
  const proven = found?.start === leader.start && found.group === leader.pid && anchor.alive();
  if (proven && found?.zombie === false) return [anchor].concat(others);
  anchor.close();
  if (proven) return others;
  closeAll(others);
  return undefined;
}

function unproven(leader: BrowserLeader, live: readonly number[]): Error {
  return new Error(
    `Browser leader ${leader.pid} is gone, so processes ${live.join(", ")} in its group cannot be proven to be the browser's; none was signalled`,
  );
}

/**
 * Sends `signal` through a pidfd to every live process in `leader`'s group while the leader
 * proves the group is still the browser's. When the leader is gone, an empty group means the
 * browser exited; live processes left in the group are not proven ours, so it throws instead
 * of signalling them. A signal failure other than an exited process also throws.
 */
export function signalGroup(leader: BrowserLeader, signal: NodeJS.Signals): Signalled {
  const handles = provenGroup(leader);
  if (!handles) {
    const live = liveInGroup(leader.pid);
    if (live.length) throw unproven(leader, live);
    return new SignalledGroup(leader.pid, []);
  }
  const failures = handles
    .map((handle) => ({ pid: handle.pid, error: handle.signal(constants.signals[signal]) }))
    .filter(({ error }) => error !== 0 && error !== ESRCH)
    .map(({ pid, error }) => `${pid}: errno ${error}`);
  if (!failures.length) return new SignalledGroup(leader.pid, handles);
  closeAll(handles);
  throw new Error(`Cannot send ${signal} to ${failures.join(", ")}`);
}

/** Releases every group in `rounds`, also when one of them throws. */
function joined(rounds: readonly Signalled[]): Signalled {
  return {
    pids: rounds.flatMap((round) => round.pids),
    remaining: () => Array.from(new Set(rounds.flatMap((round) => round.remaining()))),
    release: () => {
      for (const round of rounds) round.release();
    },
  };
}

/**
 * Playwright starts each browser as our child and as the leader of a new process group, and the
 * browser's helpers (WebKit's network and web processes, Gecko's content processes, Chromium's
 * zygote) stay in that group. A tag in the launch environment, or a no-op switch for Chromium,
 * identifies the browser's leader once the launch resolves; its PID and start time are kept.
 * Teardown proves ownership again through the leader at every use, reads only stat, and signals
 * only through pidfds. Linux only: elsewhere nothing is recorded.
 */
export class LaunchedBrowserProcesses implements BrowserProcessTree {
  readonly tag = crypto.randomUUID();
  #leaders: BrowserLeader[] = [];
  recordError: unknown;
  get recorded(): boolean {
    return this.#leaders.length > 0;
  }
  /** Adds the tag to `options`; Chromium also gets it as a switch it ignores. */
  options<O extends object>(engine: Engine, options: O & Taggable): O & Taggable {
    const env = { ...(options.env ?? process.env), [TAG]: this.tag };
    if (engine !== "chromium") return { ...options, env };
    const args = (options.args ?? []).concat(`${SWITCH}=${this.tag}`);
    return { ...options, env, args };
  }
  /** Records the launched browser's leader. Call once its launch resolved; it never throws. */
  record(): void {
    try {
      for (const pid of children()) {
        const leader = launchedLeader(pid, this.tag);
        if (leader) this.#leaders.push(leader);
      }
    } catch (error) {
      this.recordError = error;
    }
  }
  members(): number[] {
    return this.#leaders.flatMap((leader) => liveInGroup(leader.pid));
  }
  kill(): Signalled {
    const rounds: Signalled[] = [];
    try {
      for (const leader of this.#leaders) rounds.push(signalGroup(leader, "SIGKILL"));
    } catch (error) {
      joined(rounds).release();
      throw error;
    }
    return joined(rounds);
  }
  describe(pids: readonly number[]): Promise<string> {
    return describeProcesses(pids);
  }
}

/** Launches with a tag and records the browser's leader once the launch resolves. */
export function launchTracked<T, O extends object>(
  engine: Engine,
  options: O & Taggable,
  launch: (options: O & Taggable) => Promise<T>,
): { creation: Promise<T>; processes: LaunchedBrowserProcesses } {
  const tree = new LaunchedBrowserProcesses();
  const creation = launch(tree.options(engine, options)).then((resource) => {
    tree.record();
    return resource;
  });
  return { creation, processes: tree };
}

interface DescribeOptions {
  deadlineMs?: number;
  command?: string[];
  /** Called with the listing process's PID once it is spawned. */
  spawned?: (pid: number) => void;
}

/**
 * `ps --forest` with each process's kernel wait channel. `ps` reads every listed process's
 * memory and can block on a stuck one, so it runs asynchronously; past `deadlineMs` it is killed
 * and abandoned, and the listing says so.
 */
export async function describeProcesses(
  pids: readonly number[],
  { deadlineMs = DESCRIBE_MS, command = ["ps"], spawned }: DescribeOptions = {},
): Promise<string> {
  if (!pids.length) return "(no live processes)";
  const args = ["--forest", "-o", "pid,ppid,pgid,stat,wchan:32,etimes,args", "-p", pids.join(",")];
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(command.concat(args), { stdout: "pipe", stderr: "ignore" });
  } catch (error) {
    return `ps failed: ${String(error)}; PIDs ${pids.join(", ")}`;
  }
  spawned?.(child.pid);
  const listing = new Response(child.stdout as ReadableStream).text();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), deadlineMs);
  });
  try {
    const text = await Promise.race([listing, late]);
    if (text !== undefined) return text.trimEnd();
    child.kill("SIGKILL");
    child.unref();
    void listing.catch(() => {});
    return `ps did not finish within ${deadlineMs} ms; PIDs ${pids.join(", ")}`;
  } finally {
    clearTimeout(timer);
  }
}
