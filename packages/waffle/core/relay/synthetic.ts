// A synthetic `/etc` file another lane of the process opened. Its text is the same in every realm
// (core/synthetic-files.ts), so this realm builds it locally; only the open description's offset
// is shared, and the kernel serves it from the opener's cell (`ENDPOINT_IO`).
import { EBADF } from "../control/errno.js";
import { markUnmappableEndpoint } from "../descriptor-adopt.js";
import type { DescriptorTable, Stream } from "../descriptors.js";
import { createSyntheticFile } from "../devices.js";
import type { AdoptedSlot, FileHandle } from "../filesystem.js";
import type { EndpointRelay } from "./endpoint.js";
import { DeviceEndpoint, deviceUnitOf } from "../slot-kind.js";
import {
  syntheticFileFromCode,
  syntheticFileText,
  type SyntheticFileName,
} from "../synthetic-files.js";
import { VirtualWhence, type VirtualCursor } from "../virtual-cursor.js";

/** The offset of a description the kernel serves, named by the slot one binding holds. */
class RelayedCursor implements VirtualCursor {
  constructor(
    private readonly handle: FileHandle,
    private readonly relay: EndpointRelay,
  ) {}

  tell(): bigint | number {
    const slot = this.relay.slotOf(this.handle);
    return slot ? this.relay.tell(slot) : -EBADF;
  }

  claim(_length: number, requested: number): number {
    const slot = this.relay.slotOf(this.handle);
    return slot ? this.relay.claim(slot, requested) : -EBADF;
  }

  seek(delta: bigint, whence: number): bigint | number {
    const slot = this.relay.slotOf(this.handle);
    if (!slot) return -EBADF;
    // Reading the offset needs either right, as `fd_seek` by 0 from it does in the opener's lane.
    if (delta === 0n && whence === VirtualWhence.CUR) return this.relay.tell(slot);
    return this.relay.seek(slot, delta, whence);
  }

  remaining(): number {
    const slot = this.relay.slotOf(this.handle);
    if (!slot) return -EBADF;
    const readiness = this.relay.readiness(slot);
    return readiness.error === undefined ? (readiness.nbytes ?? 0) : -readiness.error;
  }
}

/**
 * One binding's view of the synthetic file: its own slot names the description to the kernel, so
 * every operation is authorized against the grant of the descriptor the guest named, a dup's
 * included (`withHandle`). Only the kernel reaches the offset, so exec and spawn cannot carry it.
 */
function relayedSyntheticFile(
  file: SyntheticFileName,
  text: string,
  handle: FileHandle,
  relay: EndpointRelay,
): Stream {
  const stream: Stream = {
    ...createSyntheticFile(file, text, 0, new RelayedCursor(handle, relay)),
    kernelHandle: handle,
    withHandle: (next) => relayedSyntheticFile(file, text, next, relay),
  };
  return markUnmappableEndpoint(stream);
}

/**
 * Install the synthetic-file materializer of a lane that cannot map the offset cells its process
 * holds (a thread in its own realm): an adopted synthetic file whose offset the kernel serves is
 * read here at that offset, through `relay`. `machineId` is the root's, as the opener's text used.
 */
export function installRelayedSyntheticFiles(
  table: DescriptorTable,
  relay: EndpointRelay,
  machineId: string | undefined,
): void {
  table.setDeviceMaterializer(DeviceEndpoint.SYNTHETIC_FILE, (slot: AdoptedSlot) => {
    const file = syntheticFileFromCode(deviceUnitOf(slot.endpointId));
    if (!slot.relay || file === undefined) return undefined;
    const text = syntheticFileText(file, machineId);
    if (text === undefined) return undefined;
    return relayedSyntheticFile(file, text, slot.binding.handle, relay);
  });
}
