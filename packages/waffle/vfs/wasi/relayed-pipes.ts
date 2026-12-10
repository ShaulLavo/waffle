import type { DescriptorTable } from "../../core/descriptors.js";
import type { DescriptorControl } from "../../core/filesystem.js";
import { installRelayedPipes, type RelayedPipeWait } from "../../core/relayed-pipe.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { endpointRelayClient } from "./endpoint-relay-client.js";

/** What a lane's relayed pipe ends need: the table that adopts them and how they wait. */
export type RelayedPipeInstall = [table: DescriptorTable, wait: RelayedPipeWait];

/**
 * Serve the pipe ends `table` adopts from another realm through the kernel, over `client`, naming
 * the slots `control` holds handles for.
 */
export function installRelayedPipeEnds(
  client: VfsGuestClient,
  control: DescriptorControl,
  ...[table, wait]: RelayedPipeInstall
): void {
  installRelayedPipes(table, endpointRelayClient(client, control), wait);
}
