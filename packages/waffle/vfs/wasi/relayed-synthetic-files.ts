import type { DescriptorTable } from "../../core/descriptors.js";
import type { DescriptorControl } from "../../core/filesystem.js";
import { installRelayedSyntheticFiles } from "../../core/relay/synthetic.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { endpointRelayClient } from "./endpoint-relay-client.js";

/** What a lane hands the synthetic-file relay: the descriptor table that adopts the files. */
export type RelayedSyntheticInstall = [table: DescriptorTable];

/**
 * Serve the synthetic files `table` adopts from another realm through the kernel, over `client`:
 * a file such as `/etc/hosts` that another lane opened, whose offset the kernel holds. `machineId`
 * is the root's, which a synthetic file's text uses. Only a lane that asks for it installs it.
 */
export function installRelayedSyntheticEndpoints(
  client: VfsGuestClient,
  control: DescriptorControl,
  machineId: string | undefined,
  ...[table]: RelayedSyntheticInstall
): void {
  installRelayedSyntheticFiles(table, endpointRelayClient(client, control), machineId);
}
