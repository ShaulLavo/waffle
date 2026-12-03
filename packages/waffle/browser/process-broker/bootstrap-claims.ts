import type { PipeEndpointHandle } from "../../proc/pipes.js";
import type { WorkerProcessTransport } from "../../proc/worker-client.js";
import {
  isWorkerPipeDescriptorToken,
  isWorkerPtyDescriptorToken,
} from "../../proc/worker-pipes.js";

type Claimed<T> = T & { readonly bootstrapClaim: SharedArrayBuffer };

export interface BootstrapCapabilities<Filesystem extends object, Outcome extends object> {
  filesystem: Filesystem;
  runtimeProcess: WorkerProcessTransport;
  outcome: Outcome;
  startupStderr?: PipeEndpointHandle;
}

/**
 * The only builder of the runtime-owned capability records a Worker's bootstrap carries. It
 * puts the image's claim (see core/control/bootstrap-claim) on each one: the transport, the
 * filesystem connection and the identity nested in the transport, the pipe registry handle,
 * inherited pipe and pty tokens with their endpoints' registries, the startup stderr endpoint,
 * and the outcome. User spawn metadata beside them is never copied or changed.
 */
export function claimBootstrapCapabilities<Filesystem extends object, Outcome extends object>(
  claim: SharedArrayBuffer,
  records: BootstrapCapabilities<Filesystem, Outcome>,
): BootstrapCapabilities<Claimed<Filesystem>, Claimed<Outcome>> {
  const stamp = <T extends object>(record: T): Claimed<T> => ({ ...record, bootstrapClaim: claim });
  const endpoint = (handle: PipeEndpointHandle) =>
    stamp(handle.registry ? { ...handle, registry: stamp(handle.registry) } : handle);
  const token = (value: unknown): unknown => {
    if (isWorkerPipeDescriptorToken(value)) return { ...value, endpoint: endpoint(value.endpoint) };
    if (isWorkerPtyDescriptorToken(value))
      return stamp({ ...value, read: endpoint(value.read), write: endpoint(value.write) });
    return value;
  };
  const transport = records.runtimeProcess;
  return {
    filesystem: stamp(records.filesystem),
    runtimeProcess: stamp({
      ...transport,
      resources: transport.resources.map(token),
      data: claimedData(transport.data, stamp),
    }),
    outcome: stamp(records.outcome),
    startupStderr: records.startupStderr && endpoint(records.startupStderr),
  };
}

/** Only the runtime's own `filesystem` and `pipeRegistry` entries are replaced. */
function claimedData(data: unknown, stamp: <T extends object>(record: T) => T): unknown {
  if (!data || typeof data !== "object") return data;
  const { filesystem, pipeRegistry } = data as { filesystem?: unknown; pipeRegistry?: unknown };
  const claimed: Record<string, unknown> = { ...data };
  if (filesystem && typeof filesystem === "object") claimed.filesystem = stamp(filesystem);
  if (pipeRegistry && typeof pipeRegistry === "object") claimed.pipeRegistry = stamp(pipeRegistry);
  return claimed;
}
