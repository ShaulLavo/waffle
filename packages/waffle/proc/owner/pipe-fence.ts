import { directoryState } from "../directory.js";
import { atomicsLoad, atomicsWaitAsyncFor, Int32ArrayConstructor } from "../intrinsics.ts";
import { readOutcome } from "../outcome.js";
import { ProcessErrno, ProcessError } from "../types.js";
import type { OwnerLaneView } from "./lane.js";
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

  constructor(private readonly host: NamedPipeFenceHost) {}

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
    const wake = new Int32ArrayConstructor(image.handle.directory, 4, 1);
    for (;;) {
      // Sample before every terminal check, so one published after it fails the arm.
      const sample = atomicsLoad(wake, 0);
      const changed = this.signal.promise;
      if (this.terminal(image, names, announced)) return;
      await Promise.race([
        atomicsWaitAsyncFor(wake, 0, sample, this.host.recheckMs ?? FENCE_RECHECK_MS).value,
        changed,
      ]);
    }
  }

  /** True to proceed; throws on any other terminal; false to keep waiting. */
  private terminal(image: OwnerImage, names: readonly string[], announced: number): boolean {
    if (this.host.faulted()) throw new OwnerFaulted("process owner faulted");
    const received = this.host.received(image.key);
    if (image.retired || received === undefined)
      throw new ProcessError(ProcessErrno.SRCH, "spawning image has retired");
    if (readOutcome(directoryState(image.handle).signals.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "process has exited");
    if (this.registered(image, names)) return true;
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

function missing(): ProcessError {
  return new ProcessError(ProcessErrno.BADF, "spawn names a pipe this root never registered");
}
