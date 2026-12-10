import type { DescriptorTable } from "../../core/descriptors.js";
import type { DescriptorControl } from "../../core/filesystem.js";
import { installRelayedPipes, type RelayedPipeWait } from "../../core/relay/pipe.js";
import { installRelayedSyntheticFiles } from "../../core/relay/synthetic.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { endpointRelayClient } from "./endpoint-relay-client.js";

/** What a lane's relayed endpoints need: the table that adopts them and how pipe ends wait. */
export type RelayedEndpointInstall = [table: DescriptorTable, wait: RelayedPipeWait];

/**
 * Serve the endpoints `table` adopts from another realm through the kernel, over `client`, naming
 * the slots `control` holds handles for: pipe ends whose rings the kernel holds, and synthetic
 * files whose offsets it serves. `machineId` is the root's, which a synthetic file's text uses.
 */
export function installRelayedEndpoints(
  client: VfsGuestClient,
  control: DescriptorControl,
  machineId: string | undefined,
  ...[table, wait]: RelayedEndpointInstall
): void {
  const relay = endpointRelayClient(client, control);
  installRelayedPipes(table, relay, wait);
  installRelayedSyntheticFiles(table, relay, machineId);
}
