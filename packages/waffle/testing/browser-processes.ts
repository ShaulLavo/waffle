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

/** The operating-system processes behind one launched browser. */
export interface BrowserProcessTree {
  /** True once the launch found the browser's process group. */
  readonly recorded: boolean;
  /** Live processes proven to belong to the browser, by PID. */
  members(): number[];
  /** SIGKILLs the processes proven to belong to the browser and returns their PIDs. */
  kill(): number[];
  /** A process listing for a teardown diagnostic. */
  describe(pids: readonly number[]): Promise<string>;
}

interface Stat {
  readonly parent: number;
  readonly group: number;
  readonly zombie: boolean;
}

/** One process held through a pidfd, with its group and tag read while it was held. */
interface Member {
  readonly handle: ProcessHandle;
  readonly tagged: boolean;
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return undefined;
  }
}

function stat(pid: number): Stat | undefined {
  const text = read(`/proc/${pid}/stat`);
  if (!text) return undefined;
  // Fields after the parenthesized command: state, ppid, pgrp, ...
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(fields[1]), group: Number(fields[2]), zombie: fields[0] === "Z" };
}

function processIds(): number[] {
  if (process.platform !== "linux") return [];
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number);
}

function carries(pid: number, tag: string): boolean {
  if (read(`/proc/${pid}/environ`)?.split("\0").includes(`${TAG}=${tag}`)) return true;
  // Chromium rewrites its environ and its command line for its process title, so it carries the
  // tag as a switch, and its command line becomes one space-separated string.
  return read(`/proc/${pid}/cmdline`)?.split(/[\0 ]/).includes(`${SWITCH}=${tag}`) ?? false;
}

function closeAll(members: readonly Member[]): void {
  for (const member of members) member.handle.close();
}

/**
 * Opens `pid` when it is a live member of `group`. The pidfd is opened first and checked after
 * the reads, so the group and tag describe this process even if its PID is reused meanwhile.
 * Reading a tag reads the process's memory, which a stuck process can block, so only the anchor
 * search passes `tag`.
 */
function openMember(pid: number, group: number, tag?: string): Member | undefined {
  const handle = ProcessHandle.open(pid);
  if (!handle) return undefined;
  const found = stat(pid);
  const tagged = tag !== undefined && found?.group === group && carries(pid, tag);
  if (found && !found.zombie && found.group === group && handle.alive()) return { handle, tagged };
  handle.close();
  return undefined;
}

function anchor(tag: string, group: number): Member | undefined {
  for (const pid of processIds()) {
    const member = openMember(pid, group, tag);
    if (member?.tagged) return member;
    member?.handle.close();
  }
  return undefined;
}

/**
 * The live members of `group`, provided it is still the browser's group. A process carrying the
 * tag anchors the inventory: it is found first and must still be alive and in the group after
 * every other read. A numeric group ID can be reused only once all of its members have exited, so
 * while the anchor lives every other process read in the group belongs to the browser. Without
 * an anchor the group is not proven ours and the inventory is empty.
 */
function inventory(tag: string, group: number): Member[] {
  const first = anchor(tag, group);
  if (!first) return [];
  const members = [first].concat(
    processIds()
      .filter((pid) => pid !== first.handle.pid)
      .map((pid) => openMember(pid, group))
      .filter((member): member is Member => member !== undefined),
  );
  if (first.handle.alive() && stat(first.handle.pid)?.group === group) return members;
  closeAll(members);
  return [];
}

/** PIDs of the live processes proven to be in the browser's `group`. */
export function ownedMembers(tag: string, group: number): number[] {
  const members = inventory(tag, group);
  closeAll(members);
  return members.map((member) => member.handle.pid);
}

/**
 * Sends `signal` through a pidfd to every process proven to be in the browser's `group`, and
 * returns their PIDs. Nothing is signalled when the inventory is empty. A failure other than
 * an already exited process throws.
 */
export function signalOwned(tag: string, group: number, signal: NodeJS.Signals): number[] {
  const members = inventory(tag, group);
  const failures: string[] = [];
  try {
    for (const member of members) {
      const error = member.handle.signal(constants.signals[signal]);
      if (error !== 0 && error !== ESRCH) failures.push(`${member.handle.pid}: errno ${error}`);
    }
  } finally {
    closeAll(members);
  }
  if (failures.length) throw new Error(`Cannot send ${signal} to ${failures.join(", ")}`);
  return members.map((member) => member.handle.pid);
}

/** True when `pid` is our child, leads its own process group and carries `tag`. */
function launchedLeader(pid: number, tag: string): boolean {
  const handle = ProcessHandle.open(pid);
  if (!handle) return false;
  try {
    const found = stat(pid);
    if (!found || found.parent !== process.pid || found.group !== pid) return false;
    return carries(pid, tag) && handle.alive();
  } finally {
    handle.close();
  }
}

/**
 * Playwright starts each browser as our child and as the leader of a new process group, and the
 * browser's helpers (WebKit's network and web processes, Gecko's content processes, Chromium's
 * zygote) stay in that group. A tag in the launch environment, or a no-op switch for Chromium,
 * identifies the group once the launch resolves. Teardown proves ownership again at every use
 * and signals only through pidfds. Linux only: elsewhere nothing is recorded.
 */
export class LaunchedBrowserProcesses implements BrowserProcessTree {
  readonly tag = crypto.randomUUID();
  #groups = new Set<number>();
  get recorded(): boolean {
    return this.#groups.size > 0;
  }
  /** Adds the tag to `options`; Chromium also gets it as a switch it ignores. */
  options<O extends object>(engine: Engine, options: O & Taggable): O & Taggable {
    const env = { ...(options.env ?? process.env), [TAG]: this.tag };
    if (engine !== "chromium") return { ...options, env };
    const args = (options.args ?? []).concat(`${SWITCH}=${this.tag}`);
    return { ...options, env, args };
  }
  /** Records the launched browser's process group. Call once its launch resolved. */
  record(): void {
    for (const pid of processIds()) if (launchedLeader(pid, this.tag)) this.#groups.add(pid);
  }
  members(): number[] {
    return Array.from(this.#groups).flatMap((group) => ownedMembers(this.tag, group));
  }
  kill(): number[] {
    return Array.from(this.#groups).flatMap((group) => signalOwned(this.tag, group, "SIGKILL"));
  }
  describe(pids: readonly number[]): Promise<string> {
    return describeProcesses(pids);
  }
}

/** Launches with a tag and records the browser's processes once the launch resolves. */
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

/**
 * `ps --forest` with each process's kernel wait channel. `ps` reads every listed process's
 * memory and can block on a stuck one, so it runs asynchronously; past `deadlineMs` it is killed
 * and abandoned, and the listing says so.
 */
export async function describeProcesses(
  pids: readonly number[],
  { deadlineMs = DESCRIBE_MS, command = ["ps"] }: { deadlineMs?: number; command?: string[] } = {},
): Promise<string> {
  if (!pids.length) return "(no live processes)";
  const args = ["--forest", "-o", "pid,ppid,pgid,stat,wchan:32,etimes,args", "-p", pids.join(",")];
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(command.concat(args), { stdout: "pipe", stderr: "ignore" });
  } catch (error) {
    return `ps failed: ${String(error)}; PIDs ${pids.join(", ")}`;
  }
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
