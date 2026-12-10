import type { KernelEndpointServer } from "../../vfs/worker/host-client.js";
import type { ServedCursors } from "./served-cursors.js";
import type { ServedPipes } from "./served-pipes.js";

/**
 * The launched images that may still map each process directory. An image leaves once its
 * physical stop is proven. A stop that proves nothing, such as a memory group member's, leaves
 * the directory possibly mapped for good.
 */
export class MappedDirectories {
  private readonly images = new Map<string, Set<object>>();
  private readonly unproven = new Set<string>();
  private readonly waiters = new Map<string, (() => void)[]>();

  mapped(directory: string, image: object): void {
    const images = this.images.get(directory) ?? new Set<object>();
    this.images.set(directory, images);
    images.add(image);
  }

  stopped(directory: string, image: object, proven: boolean): void {
    const images = this.images.get(directory);
    if (!images?.delete(image)) return;
    if (!proven) this.unproven.add(directory);
    if (images.size) return;
    this.images.delete(directory);
    for (const wake of this.waiters.get(directory) ?? []) wake();
    this.waiters.delete(directory);
  }

  /** A retired root nobody asks about: drop what is left of its record. */
  forget(directory: string): void {
    this.unproven.delete(directory);
  }

  /**
   * Resolves `true` once no image of `directory` may still map it, or `false` when a stop proved
   * nothing. Never settles while a stop is outstanding, such as one that failed.
   */
  async unmapped(directory: string): Promise<boolean> {
    if (this.images.has(directory)) {
      const stopped = Promise.withResolvers<void>();
      const waiters = this.waiters.get(directory) ?? [];
      this.waiters.set(directory, waiters);
      waiters.push(stopped.resolve);
      await stopped.promise;
    }
    return !this.unproven.delete(directory);
  }
}

/** The fs kernel maps a pipe no adopted root's directory can be charged for. */
class UnchargedPipeMap extends Error {
  constructor(pipeId: string, rootPid: number | undefined) {
    const root = rootPid === undefined ? "no root" : `root ${rootPid}, which is no longer adopted`;
    super(`The fs kernel mapped pipe ${pipeId} of ${root}, so no process directory counts it`);
    this.name = "UnchargedPipeMap";
  }
}

/**
 * The pipes the fs kernel maps, as mappers of their roots' directories. A mapped pipe's shared
 * state includes its root directory's wake word and the root's growable pipe registry, so a
 * command root's refund, which waits for `MappedDirectories.unmapped`, waits for the kernel too.
 */
export class KernelMappedPipes {
  private readonly pipes = new Map<
    string,
    { readonly directory: string; readonly token: object }
  >();

  /** `directoryOf`: an adopted root's process directory id. */
  constructor(
    private readonly directories: MappedDirectories,
    private readonly directoryOf: (rootPid: number) => string | undefined,
  ) {}

  /**
   * The kernel maps pipe `pipeId`, attached for root `rootPid`. Every pipe a process can install
   * was attached for that process's root while the root was adopted, and a mapping needs a live
   * process of it, so a pipe with no adopted root throws: its directory would be refunded while
   * the kernel still maps it.
   */
  mapped(pipeId: string, rootPid: number | undefined): void {
    if (this.pipes.has(pipeId)) return;
    const directory = rootPid === undefined ? undefined : this.directoryOf(rootPid);
    if (directory === undefined) throw new UnchargedPipeMap(pipeId, rootPid);
    const token = {};
    this.pipes.set(pipeId, { directory, token });
    this.directories.mapped(directory, token);
  }

  /** The kernel let go of the pipe, or its stop was proven. */
  unmapped(pipeId: string): void {
    const pipe = this.pipes.get(pipeId);
    if (!pipe) return;
    this.pipes.delete(pipeId);
    this.directories.stopped(pipe.directory, pipe.token, true);
  }
}

/**
 * Serve the page's pipes to the fs kernel, which counts as a mapper of each pipe's root
 * directory in `ledger` until it lets the pipe go, and the synthetic-file cursors guests posted.
 * A terminal hold the kernel retires goes to `releaseTerminal`, which hands it to the process owner.
 */
export function kernelEndpointServer(
  pipes: ServedPipes,
  ledger: KernelMappedPipes,
  cursors: ServedCursors,
  releaseTerminal: (endpointId: number, installer: number) => void,
  report: (error: unknown) => void,
): KernelEndpointServer {
  return {
    async map(pipeId, installer) {
      const handle = await pipes.sharedHandle(pipeId, installer);
      if (!handle) return undefined;
      // A map that cannot be charged is still served: refusing it would leak the ring reference
      // the kernel maps the pipe to release.
      try {
        ledger.mapped(pipeId, pipes.rootOf(pipeId));
      } catch (error) {
        report(error);
      }
      return handle;
    },
    unmap: (pipeId) => ledger.unmapped(pipeId),
    fault: report,
    cursor: (cursorId, installer) => cursors.cursor(cursorId, installer),
    cursorReleased: (cursorId) => cursors.released(cursorId),
    terminalReleased: releaseTerminal,
  };
}
