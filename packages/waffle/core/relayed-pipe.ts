import { atomicsLoad, atomicsWait } from "../proc/intrinsics/core.js";
import { EAGAIN, EBADF, EINTR } from "./control/errno.js";
import { markUnmappableEndpoint } from "./descriptor-adopt.js";
import {
  descriptorKernelFd,
  descriptorSlotIncarnation,
  type Descriptor,
  type DescriptorTable,
  type Readiness,
  type Stream,
} from "./descriptors.js";
import type { AdoptedSlot } from "./filesystem.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "./rights.js";
import { SlotKind } from "./slot-kind.js";

/** The caller's kernel slot a relayed transfer names: the kernel checks its exact grant. */
export interface RelaySlot {
  readonly fd: number;
  readonly incarnation: number;
}

/**
 * Nonblocking transfers on a pipe end this realm cannot map, which the kernel serves from the ring
 * its installing lane handed over (`ENDPOINT_IO`). Results are byte counts or negative WASI errnos.
 */
export interface EndpointRelay {
  tryRead(slot: RelaySlot, chunks: readonly Uint8Array[]): number;
  tryWrite(slot: RelaySlot, chunks: readonly Uint8Array[]): number;
  readiness(slot: RelaySlot): Readiness;
}

/** How a relayed transfer blocks: on the same word, and under the same checks, as a local one. */
export interface RelayedPipeWait {
  /**
   * The word every ring change of the process's pipes notifies, and a job stop too: its process
   * directory's wake. The wait on it has no timeout, so it must be the pipes' own word.
   */
  readonly wake: Int32Array;
  /** The guest's stop and fatal check, run before each attempt: a job stop parks here. */
  checkActive(): void;
  /** Whether a signal is pending: a blocked transfer then returns `-EINTR`. */
  interrupted(): boolean;
}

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
  table.setSlotMaterializer(SlotKind.PIPE, (slot) => relayedPipe(slot, table, relay, wait));
}

function relayedPipe(
  slot: AdoptedSlot,
  table: DescriptorTable,
  relay: EndpointRelay,
  wait: RelayedPipeWait,
): Stream | undefined {
  if (!slot.relay) return undefined;
  // Only the kernel reaches the ring, so exec and spawn cannot carry the end yet.
  return markUnmappableEndpoint(new RelayedPipe(table, relay, wait));
}

/**
 * A pipe end whose ring another realm maps, served by the kernel. It keeps no state of its own:
 * every transfer and readiness read goes to the kernel's view of the ring, so it sees what the
 * holding lane sees. Its fdflags are not shared with the holder, so a blocking read stays a
 * blocking read here whatever the holder sets.
 */
class RelayedPipe implements Stream {
  readonly kind = "pipe" as const;
  constructor(
    private readonly table: DescriptorTable,
    private readonly relay: EndpointRelay,
    private readonly wait: RelayedPipeWait,
  ) {}
  get notification(): Int32Array {
    return this.wait.wake;
  }
  tryRead(chunks: readonly Uint8Array[]): number {
    return this.throughSlot(RIGHT_FD_READ, (slot) => this.relay.tryRead(slot, chunks));
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    return this.throughSlot(RIGHT_FD_WRITE, (slot) => this.relay.tryWrite(slot, chunks));
  }
  read(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryRead(chunks));
  }
  write(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryWrite(chunks));
  }
  readiness(): Readiness {
    let state: Readiness = { readable: false, writable: false, hangup: false, error: EBADF };
    this.throughSlot(RIGHT_POLL_FD_READWRITE, (slot) => {
      state = this.relay.readiness(slot);
      return state.error === EBADF ? -EBADF : 0;
    });
    return state;
  }
  /**
   * Run `operation` through a slot of this lane that binds this end with `right`. Dups share the
   * stream, and another lane may have closed the slot this lane still lists, so a slot the kernel
   * finds gone (`-EBADF`) gives way to the next; with none left the end is gone.
   */
  private throughSlot(right: bigint, operation: (slot: RelaySlot) => number): number {
    for (const slot of this.slotsWith(right)) {
      const result = operation(slot);
      if (result !== -EBADF) return result;
    }
    return -EBADF;
  }
  private slotsWith(right: bigint): RelaySlot[] {
    const slots: RelaySlot[] = [];
    this.table.forEach((entry) => {
      const slot = this.grants(entry, right) ? relaySlot(entry) : undefined;
      if (slot) slots.push(slot);
    });
    return slots;
  }
  private grants(entry: Descriptor, right: bigint): boolean {
    return entry.resource === this && (entry.rightsBase & right) === right;
  }
  private block(transfer: () => number): number {
    for (;;) {
      const observed = atomicsLoad(this.wait.wake, 0);
      this.wait.checkActive();
      const result = transfer();
      if (result !== -EAGAIN) return result;
      if (this.wait.interrupted()) return -EINTR;
      atomicsWait(this.wait.wake, 0, observed);
    }
  }
}

function relaySlot(entry: Descriptor): RelaySlot | undefined {
  const fd = descriptorKernelFd(entry);
  if (fd === undefined) return undefined;
  return { fd, incarnation: descriptorSlotIncarnation(entry) ?? 0 };
}
