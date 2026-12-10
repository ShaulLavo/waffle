import { atomicsLoad, atomicsWait } from "../proc/intrinsics/core.js";
import { EAGAIN, EBADF, EINTR } from "./control/errno.js";
import { markUnmappableEndpoint } from "./descriptor-adopt.js";
import type { DescriptorTable, Readiness, Stream } from "./descriptors.js";
import type { AdoptedSlot, FileHandle } from "./filesystem.js";
import { SlotKind } from "./slot-kind.js";

/** The kernel slot a relayed transfer names: the kernel checks that slot's exact grant. */
export interface RelaySlot {
  readonly fd: number;
  readonly incarnation: number;
}

/**
 * Nonblocking transfers on a pipe end this realm cannot map, which the kernel serves from the ring
 * its installing lane handed over (`ENDPOINT_IO`). Results are byte counts or negative WASI errnos.
 */
export interface EndpointRelay {
  /** The slot a binding's handle holds now, or `undefined` once it holds none. */
  slotOf(handle: FileHandle): RelaySlot | undefined;
  tryRead(slot: RelaySlot, chunks: readonly Uint8Array[]): number;
  tryWrite(slot: RelaySlot, chunks: readonly Uint8Array[]): number;
  readiness(slot: RelaySlot): Readiness;
}

/** How a relayed transfer blocks: on the same word, and under the same checks, as a local one. */
export interface RelayedPipeWait {
  /**
   * The lane's process directory wake: a job stop notifies it, and so does every ring change of a
   * pipe created under the process's root. A pipe from elsewhere notifies its own word instead.
   */
  readonly wake: Int32Array;
  /** The guest's stop and fatal check, run before each attempt: a job stop parks here. */
  checkActive(): void;
  /** Whether a signal is pending: a blocked transfer then returns `-EINTR`. */
  interrupted(): boolean;
}

/**
 * How long a blocked transfer on a pipe whose ring notifies another word sleeps between attempts,
 * as a local pipe end whose wake word is not its directory's does.
 */
const FOREIGN_WAKE_RECHECK_MS = 10;

/**
 * Install the pipe-end materializer of a lane that cannot map the pipe rings its process holds
 * (a thread in its own realm): an adopted pipe end whose ring the kernel holds is served through
 * `relay`, and blocks under `wait` as a local pipe end does.
 */
export function installRelayedPipes(
  table: DescriptorTable,
  relay: EndpointRelay,
  wait: RelayedPipeWait,
): void {
  table.setSlotMaterializer(SlotKind.PIPE, (slot) => relayedPipe(slot, relay, wait));
}

function relayedPipe(
  slot: AdoptedSlot,
  relay: EndpointRelay,
  wait: RelayedPipeWait,
): Stream | undefined {
  if (!slot.relay) return undefined;
  return endpoint(new RelayedPipe(slot.binding.handle, relay, wait, slot.directoryWake));
}

/** Only the kernel reaches the ring, so exec and spawn cannot carry the end yet. */
function endpoint(pipe: RelayedPipe): RelayedPipe {
  return markUnmappableEndpoint(pipe);
}

/**
 * One binding's view of a pipe end whose ring another realm maps, served by the kernel. Each
 * binding, a dup's included, has its own view on its own slot (`withHandle`), and every transfer
 * names that slot, so the kernel authorizes it against the grant of the descriptor the guest
 * named. A view keeps no state of the pipe: the kernel's view of the ring is what the holding lane
 * sees. Its fdflags are not shared with the holder, so a blocking read stays a blocking read here
 * whatever the holder sets.
 */
class RelayedPipe implements Stream {
  readonly kind = "pipe" as const;
  constructor(
    readonly kernelHandle: FileHandle,
    private readonly relay: EndpointRelay,
    private readonly wait: RelayedPipeWait,
    /** The ring notifies `wait.wake`, the process directory's word, so a wait on it never misses. */
    private readonly directoryWake: boolean,
  ) {}
  /**
   * The word a poll may sleep on with no timeout: the process directory's, only when the ring
   * notifies it. A pipe from elsewhere has none here, so a poll rechecks it as it rechecks any
   * stream without one.
   */
  get notification(): Int32Array | undefined {
    return this.directoryWake ? this.wait.wake : undefined;
  }
  withHandle(handle: FileHandle): Stream {
    return endpoint(new RelayedPipe(handle, this.relay, this.wait, this.directoryWake));
  }
  tryRead(chunks: readonly Uint8Array[]): number {
    const slot = this.relay.slotOf(this.kernelHandle);
    return slot ? this.relay.tryRead(slot, chunks) : -EBADF;
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    const slot = this.relay.slotOf(this.kernelHandle);
    return slot ? this.relay.tryWrite(slot, chunks) : -EBADF;
  }
  read(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryRead(chunks));
  }
  write(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryWrite(chunks));
  }
  readiness(): Readiness {
    const slot = this.relay.slotOf(this.kernelHandle);
    if (slot) return this.relay.readiness(slot);
    return { readable: false, writable: false, hangup: false, error: EBADF };
  }
  private block(transfer: () => number): number {
    for (;;) {
      const observed = atomicsLoad(this.wait.wake, 0);
      this.wait.checkActive();
      const result = transfer();
      if (result !== -EAGAIN) return result;
      if (this.wait.interrupted()) return -EINTR;
      if (this.directoryWake) atomicsWait(this.wait.wake, 0, observed);
      else atomicsWait(this.wait.wake, 0, observed, FOREIGN_WAKE_RECHECK_MS);
    }
  }
}
