import { lstatSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * A browser supervisor's shared scratch:
 * `/dev/shm/wb-<pid namespace>-<creator pid>-<creator start time>-XXXXXX`.
 * A supervisor killed outright (an owner's SIGKILL under load, the OOM killer) never reaches its
 * cleanup, and nothing else knows this tmpfs directory, so each supervisor start reclaims ours
 * whose creator is gone and that no process can still be using.
 *
 * "Still using" means a process received the directory as `WAFFLE_BROWSER_SHM_ROOT`. A process
 * whose environment this user cannot read (a non-dumpable process, hidepid) that started after
 * the directory's creator might hold it, so that directory stays. Only directories created in
 * this PID namespace are candidates: from inside one, the creators and users of the others'
 * cannot be seen. Out of scope: a process of another user, a process in another PID namespace
 * using one of ours, and a process handed the path some other way.
 */
export const SHM_ROOT = "/dev/shm";
const SHM_ROOT_VARIABLE = "WAFFLE_BROWSER_SHM_ROOT";
const SHM_NAME = /^wb-(\d+)-(\d+)-(\d+)-[A-Za-z0-9]{6}$/;
/** Rescans for processes that started while the previous scan ran; more means "unknown". */
export const SCANS = 16;

/** What a process's environment says about the shared scratch it received. */
export type Received = { readonly root: string | undefined } | "unreadable" | "gone";

/** The kernel facts reclaim reads, and the one change it makes. */
export interface ShmHost {
  readonly uid: number;
  /** This process's PID namespace inode. */
  readonly namespace: string;
  names(): string[];
  /** lstat of an entry: never follows a symlink. */
  entry(name: string): { readonly directory: boolean; readonly uid: number } | undefined;
  pids(): number[];
  /** Kernel start time (stat field 22), undefined once the process is gone. */
  startTime(pid: number): bigint | undefined;
  /** Real uid, undefined once the process is gone. */
  owner(pid: number): number | undefined;
  received(pid: number): Received;
  remove(name: string): void;
}

interface Candidate {
  readonly name: string;
  readonly createdAfter: bigint;
}

/** Our well-formed directories whose creator, by pid and start time, no longer exists. */
function orphans(host: ShmHost): Candidate[] {
  const out: Candidate[] = [];
  for (const name of host.names()) {
    const creator = SHM_NAME.exec(name);
    if (!creator || creator[1] !== host.namespace) continue;
    const entry = host.entry(name);
    if (!entry?.directory || entry.uid !== host.uid) continue;
    const start = BigInt(creator[3]!);
    if (host.startTime(Number(creator[2])) !== start) out.push({ name, createdAfter: start });
  }
  return out;
}

/**
 * Which orphans some process may still use. Scans repeat until one finds no process the earlier
 * scans did not read: a process started mid-scan by a holder that then exited is read on the next.
 * Returns undefined when the scans never settle.
 */
function inUse(host: ShmHost, candidates: readonly Candidate[]): Set<string> | undefined {
  const kept = new Set<string>();
  // Linux hands out pids in increasing order up to pid_max, so none is reused within the few
  // milliseconds these scans take; a rescan then costs one readdir of /proc.
  const read = new Set<number>();
  for (let scan = 0; scan < SCANS; scan++) {
    const unread = host.pids().filter((pid) => !read.has(pid));
    if (!unread.length) return kept;
    for (const pid of unread) {
      read.add(pid);
      keepFor(host, pid, candidates, kept);
    }
  }
  return undefined;
}

function keepFor(host: ShmHost, pid: number, candidates: readonly Candidate[], kept: Set<string>) {
  const received = host.received(pid);
  if (received === "gone") return;
  if (received !== "unreadable") {
    const held = candidates.find(({ name }) => received.root === join(SHM_ROOT, name));
    if (held) kept.add(held.name);
    return;
  }
  // Unreadable: any of ours it started after might be one it holds.
  const start = host.startTime(pid);
  if (start === undefined || host.owner(pid) !== host.uid) return;
  for (const candidate of candidates) if (start >= candidate.createdAfter) kept.add(candidate.name);
}

/** Removes the orphans no process can still be using; returns their names. */
export function reclaimOrphanedShm(host: ShmHost): string[] {
  const candidates = orphans(host);
  if (!candidates.length) return [];
  const kept = inUse(host, candidates);
  if (!kept) return [];
  const removed = candidates.filter(({ name }) => !kept.has(name)).map(({ name }) => name);
  for (const name of removed) host.remove(name);
  return removed;
}

function stat(pid: number): string[] | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    return text.slice(text.lastIndexOf(")") + 2).split(" ");
  } catch {
    return undefined;
  }
}

/** The kernel start time of `pid`, which a reused pid does not share. */
export function startTimeOf(pid: number): bigint | undefined {
  const field = stat(pid)?.[19];
  return field === undefined ? undefined : BigInt(field);
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

/** The inode of this process's PID namespace. */
export function pidNamespace(): string {
  return /\[(\d+)\]/.exec(readlinkSync("/proc/self/ns/pid"))![1]!;
}

/** The name prefix `mkdtemp` completes for this supervisor's shared scratch. */
export function shmPrefix(): string {
  return join(SHM_ROOT, `wb-${pidNamespace()}-${process.pid}-${startTimeOf(process.pid)}-`);
}

export const procHost: ShmHost = {
  uid: process.getuid?.() ?? -1,
  get namespace() {
    return pidNamespace();
  },
  names: () => readdirSync(SHM_ROOT),
  entry(name) {
    const entry = lstatSync(join(SHM_ROOT, name), { throwIfNoEntry: false });
    return entry && { directory: entry.isDirectory(), uid: entry.uid };
  },
  pids: () =>
    readdirSync("/proc")
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number),
  startTime: startTimeOf,
  owner(pid) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
      return uid === undefined ? undefined : Number(uid);
    } catch {
      return undefined;
    }
  },
  received(pid) {
    let environ: string;
    try {
      environ = readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch (error) {
      return errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH" ? "gone" : "unreadable";
    }
    const prefix = `${SHM_ROOT_VARIABLE}=`;
    const entry = environ.split("\0").find((each) => each.startsWith(prefix));
    return { root: entry?.slice(prefix.length) };
  },
  remove(name) {
    // Recheck the entry itself right before removal: never follow a symlink out of /dev/shm.
    const entry = lstatSync(join(SHM_ROOT, name), { throwIfNoEntry: false });
    if (entry?.isDirectory() && entry.uid === procHost.uid)
      rmSync(join(SHM_ROOT, name), { recursive: true, force: true });
  },
};
