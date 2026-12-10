import type { DescriptorTable } from "../../core/descriptors.js";
import { installRelayedPipes, type RelayedPipeWait } from "../../core/relayed-pipe.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { endpointRelayClient } from "./endpoint-relay-client.js";

/** What a lane's relayed pipe ends need: the table that adopts them and how they wait. */
export type RelayedPipeInstall = [table: DescriptorTable, wait: RelayedPipeWait];

/** Serve the pipe ends `table` adopts from another realm through the kernel, over `client`. */
export function installRelayedPipeEnds(
  client: VfsGuestClient,
  ...[table, wait]: RelayedPipeInstall
): void {
  installRelayedPipes(table, endpointRelayClient(client), wait);
}
