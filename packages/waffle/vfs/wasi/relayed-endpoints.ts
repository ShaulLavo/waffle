import type { DescriptorTable } from "../../core/descriptors.js";
import type { DescriptorControl } from "../../core/filesystem.js";
import { installRelayedPipes, type RelayedPipeWait } from "../../core/relay/pipe.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { endpointRelayClient } from "./endpoint-relay-client.js";

/** What a lane's relayed pipe ends need: the table that adopts them and how they wait. */
export type RelayedEndpointInstall = [table: DescriptorTable, wait: RelayedPipeWait];

/**
 * Serve the pipe ends `table` adopts from another realm through the kernel, over `client`, naming
 * the slots `control` holds handles for: a FIFO end, or another lane's pipe end whose ring the
 * kernel holds. Every process Worker installs this before guest code runs.
 */
export function installRelayedEndpoints(
  client: VfsGuestClient,
  control: DescriptorControl,
  ...[table, wait]: RelayedEndpointInstall
): void {
  installRelayedPipes(table, endpointRelayClient(client, control), wait);
}
