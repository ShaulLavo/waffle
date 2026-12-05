import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const TAG = "WAFFLE_BROWSER_PROCESS";

/** The launch options the tag goes into. */
type Taggable = { env?: Record<string, string | undefined>; args?: string[] };

/** The operating-system processes behind one launched browser. */
export interface BrowserProcessTree {
  /** True once the browser's process group was found after launch. */
  readonly recorded: boolean;
  /** Live processes in the browser's process group, by PID. */
  members(): number[];
  /** SIGKILL every process in the browser's process group. */
  kill(): void;
}

interface ProcessEntry {
  readonly pid: number;
  readonly group: number;
  readonly zombie: boolean;
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return undefined;
  }
}

function entry(pid: number): ProcessEntry | undefined {
  const stat = read(`/proc/${pid}/stat`);
  if (!stat) return undefined;
  // Fields after the parenthesized command: state, ppid, pgrp, ...
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { pid, group: Number(fields[2]), zombie: fields[0] === "Z" };
}

function processes(): ProcessEntry[] {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return [];
  }
  return names
    .filter((name) => /^\d+$/.test(name))
    .map((name) => entry(Number(name)))
    .filter((found): found is ProcessEntry => found !== undefined && !found.zombie);
}

function carries(pid: number, tag: string): boolean {
  // Chromium rewrites its environ and command line for its process title, so it carries the tag
  // as a switch, and its command line becomes one space-separated string.
  const marker = `${TAG}=${tag}`;
  if (read(`/proc/${pid}/environ`)?.split("\0").includes(marker)) return true;
  const switches = read(`/proc/${pid}/cmdline`)?.split(/[\0 ]/);
  return switches?.includes(`--waffle-browser-process=${tag}`) ?? false;
}

function killGroup(group: number): void {
  try {
    process.kill(-group, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/**
 * Playwright starts each browser as the leader of a new process group, and the browser's helpers
 * (WebKit's network and web processes, Gecko's content processes, Chromium's zygote) stay in it.
 * A tag in the launch environment, or a no-op switch for Chromium, identifies the group once the
 * launch resolves, so teardown can find the whole tree by PID without Playwright internals.
 */
export class LaunchedBrowserProcesses implements BrowserProcessTree {
  readonly tag = crypto.randomUUID();
  #groups = new Set<number>();
  get recorded(): boolean {
    return this.#groups.size > 0;
  }
  /** Adds the tag to `options`; Chromium also gets it as a switch it ignores. */
  options<O extends object>(
    engine: "chromium" | "firefox" | "webkit",
    options: O & Taggable,
  ): O & Taggable {
    const env = { ...(options.env ?? process.env), [TAG]: this.tag };
    if (engine !== "chromium") return { ...options, env };
    const args = (options.args ?? []).concat(`--waffle-browser-process=${this.tag}`);
    return { ...options, env, args };
  }
  /** Finds the process group of the launched browser. Call once its launch resolved. */
  record(): void {
    for (const found of processes())
      if (carries(found.pid, this.tag)) this.#groups.add(found.group);
  }
  members(): number[] {
    return processes()
      .filter((found) => this.#groups.has(found.group))
      .map((found) => found.pid);
  }
  kill(): void {
    for (const group of this.#groups) killGroup(group);
  }
}

/** Launches with a tag and records the browser's processes once the launch resolves. */
export function launchTracked<T, O extends object>(
  engine: "chromium" | "firefox" | "webkit",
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

/** `ps --forest` with each process's kernel wait channel, for a teardown diagnostic. */
export function describeProcesses(pids: readonly number[]): string {
  if (!pids.length) return "(no live processes)";
  const result = spawnSync(
    "ps",
    ["--forest", "-o", "pid,ppid,pgid,stat,wchan:32,etimes,args", "-p", pids.join(",")],
    { encoding: "utf8", timeout: 5000 },
  );
  if (result.error) return `ps failed: ${result.error.message}; PIDs ${pids.join(", ")}`;
  return result.stdout.trimEnd();
}
