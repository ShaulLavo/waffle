import { atomicsLoad, atomicsWait } from "../proc/intrinsics/core.js";
import { EAGAIN } from "./control/errno.js";
import type { DescriptorTable, Readiness, Stream } from "./descriptors.js";
import type { AdoptedSlot, EndpointRelay } from "./filesystem.js";
import { SlotKind } from "./slot-kind.js";

/** Longest single sleep of a blocked transfer between relay attempts, in milliseconds. */
const RELAY_WAIT_MS = 50;

/**
 * Install the pipe-end materializer of a lane that cannot map the pipe rings its process holds
 * (a thread in its own realm): an adopted pipe end whose ring the kernel holds is served through
 * `ENDPOINT_IO`. `wake` is the word every ring change of the process's pipes notifies, its
 * process directory's wake; a blocked transfer waits on it between attempts.
 */
export function installRelayedPipes(table: DescriptorTable, wake: Int32Array): void {
  table.setSlotMaterializer(SlotKind.PIPE, (slot, relay) => relayedPipe(slot, relay, wake));
}

function relayedPipe(
  slot: AdoptedSlot,
  relay: EndpointRelay | undefined,
  wake: Int32Array,
): Stream | undefined {
  const descId = slot.binding.grant?.descId ?? slot.binding.snapshot?.descId;
  if (!slot.relay || relay === undefined || descId === undefined) return undefined;
  return new RelayedPipe(relay, descId, wake);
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
    private readonly relay: EndpointRelay,
    private readonly descId: number,
    readonly notification: Int32Array,
  ) {}
  tryRead(chunks: readonly Uint8Array[]): number {
    return this.relay.tryRead(this.descId, chunks);
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    return this.relay.tryWrite(this.descId, chunks);
  }
  read(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryRead(chunks));
  }
  write(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryWrite(chunks));
  }
  readiness(): Readiness {
    return this.relay.readiness(this.descId);
  }
  private block(transfer: () => number): number {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0);
      const result = transfer();
      if (result !== -EAGAIN) return result;
      atomicsWait(this.notification, 0, observed, RELAY_WAIT_MS);
    }
  }
}
