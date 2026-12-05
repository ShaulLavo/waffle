import { directoryState } from "../directory.js";
import { atomicsLoad, atomicsWaitAsyncFor, Int32ArrayConstructor } from "../intrinsics.ts";
import { readOutcome } from "../outcome.js";
import { ProcessErrno, ProcessError } from "../types.js";
import type { OwnerLaneView } from "./lane.js";
import type { OwnerPipeDirectory } from "./pipe-directory.js";
import type { OwnerImage } from "./spawn.js";

/** The owner faulted while a request waited: the turn ends with no disposition at all. */
export class OwnerFaulted extends Error {
  override readonly name = "OwnerFaulted";
}

/** Backstop for a lost WebKit wake. No protocol step relies on it. */
const FENCE_RECHECK_MS = 250;

/** The pipe ids a request as sent names. A malformed body names none; P refuses it later. */
export function namedPipeIds(request: unknown): string[] {
  const resources = (request as { resources?: unknown } | null)?.resources;
  if (!Array.isArray(resources)) return [];
  const ids: string[] = [];
  for (let index = 0; index < resources.length; index++) {
    const resource = resources[index] as {
      kind?: unknown;
      pipeId?: unknown;
      read?: { pipeId?: unknown };
      write?: { pipeId?: unknown };
    } | null;
    if (resource?.kind === "pipe") pushId(ids, resource.pipeId);
    if (resource?.kind !== "pty") continue;
    pushId(ids, resource.read?.pipeId);
    pushId(ids, resource.write?.pipeId);
  }
  return ids;
}

function pushId(ids: string[], id: unknown): void {
  if (typeof id === "string" && !ids.includes(id)) ids.push(id);
}

export interface NamedPipeFenceHost {
  /** Notices the page dispatched for the image; undefined once its retirement was processed. */
  received(image: number): number | undefined;
  faulted(): boolean;
  readonly recheckMs?: number;
}

/**
 * The narrowed fence before turn P. A request that names only registered pipes passes at once.
 * Otherwise it waits, claimed and holding nothing, for the pipes it names: never for unrelated
 * registrations, and never in the scan or another image's turn.
 */
export class NamedPipeFence {
  private signal = Promise.withResolvers<void>();
  /** The waits in progress. Only these learn of a retirement; nothing outlives its wait. */
  private readonly active = new Set<ActiveWait>();

  constructor(private readonly host: NamedPipeFenceHost) {}

  /**
   * Pipe `id` of `directory` retired. A wait that names it can never see it registered again,
   * whatever its image still has in flight, so it refuses on its next check.
   */
  retired(directory: OwnerPipeDirectory, id: string): void {
    for (const wait of this.active)
      if (wait.directory === directory && wait.names.includes(id)) wait.retired = true;
    this.changed();
  }

  /** A forward arrived, an image retired or the owner faulted: every waiter checks again. */
  changed(): void {
    const signal = this.signal;
    this.signal = Promise.withResolvers<void>();
    signal.resolve();
  }

  async wait(image: OwnerImage, lane: OwnerLaneView, names: readonly string[]): Promise<void> {
    if (this.registered(image, names)) return;
    // The image counts a notice after posting it and publishes a request naming the pipe only
    // after creating it: once the page dispatched this many, a missing name was never sent.
    const announced = lane.announced();
    const received = this.host.received(image.key);
    if (received === undefined)
      throw new ProcessError(ProcessErrno.SRCH, "spawning image has retired");
    if (received >= announced) throw missing();
    const wait: ActiveWait = { directory: image.root.pipeDirectory, names, retired: false };
    this.active.add(wait);
    try {
      await this.waitFor(image, wait, announced);
    } finally {
      this.active.delete(wait);
    }
  }

  private async waitFor(image: OwnerImage, wait: ActiveWait, announced: number): Promise<void> {
    const wake = new Int32ArrayConstructor(image.handle.directory, 4, 1);
    for (;;) {
      // Sample before every terminal check, so one published after it fails the arm.
      const sample = atomicsLoad(wake, 0);
      const changed = this.signal.promise;
      if (this.terminal(image, wait, announced)) return;
      await Promise.race([
        atomicsWaitAsyncFor(wake, 0, sample, this.host.recheckMs ?? FENCE_RECHECK_MS).value,
        changed,
      ]);
    }
  }

  /** True to proceed; throws on any other terminal; false to keep waiting. */
  private terminal(image: OwnerImage, wait: ActiveWait, announced: number): boolean {
    if (this.host.faulted()) throw new OwnerFaulted("process owner faulted");
    const received = this.host.received(image.key);
    if (image.retired || received === undefined)
      throw new ProcessError(ProcessErrno.SRCH, "spawning image has retired");
    if (readOutcome(directoryState(image.handle).signals.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "process has exited");
    if (wait.retired) throw missing();
    if (this.registered(image, wait.names)) return true;
    // A named pipe still missing once every counted notice was dispatched was rejected,
    // never registered, or registered and retired again.
    if (received >= announced) throw missing();
    return false;
  }

  private registered(image: OwnerImage, names: readonly string[]): boolean {
    for (const name of names) if (!image.root.pipeDirectory.lookup(name)) return false;
    return true;
  }
}

interface ActiveWait {
  readonly directory: OwnerPipeDirectory;
  readonly names: readonly string[];
  /** A pipe it names retired while it waited. */
  retired: boolean;
}

function missing(): ProcessError {
  return new ProcessError(ProcessErrno.BADF, "spawn names a pipe this root never registered");
}
