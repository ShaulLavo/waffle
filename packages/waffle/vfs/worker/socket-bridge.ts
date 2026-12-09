import type { SocketKernelBridge } from "../../browser/net/socket-router.js";
import type { LastRefDrop } from "../kernel/ofd.js";
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js";
import type { VfsWorkerHostClient } from "./host-client.js";

/** Forward only socket-end drops to `listener`, by endpoint id. */
function socketDrops(listener: (endpointId: number) => void): (drop: LastRefDrop) => void {
  return (drop) => {
    if (drop.kind === OfdResourceKind.SOCKET_END) listener(drop.endpointId);
  };
}

/** Wrap a `VfsWorkerHostClient` + readiness promise as the narrow `SocketKernelBridge`. */
export function createSocketKernelBridge(
  ready: Promise<void>,
  host: VfsWorkerHostClient,
  onKernelStopped: (listener: () => void) => () => boolean,
): SocketKernelBridge {
  const afterReady = async <T>(run: () => Promise<T>): Promise<T> => {
    await ready;
    return run();
  };
  return {
    getProcessContext: (pid) => afterReady(() => host.getProcessContext(pid)),
    installSocketFds: (params) => afterReady(() => host.installSocketFds(params)),
    reserveSocketSlot: (params) => afterReady(() => host.reserveSocketSlot(params)),
    commitSocketSlot: (params) => afterReady(() => host.commitSocketSlot(params)),
    cancelSocketSlot: (reservationId) => afterReady(() => host.cancelSocketSlot(reservationId)),
    cancelWorkerSocketReservations: (ownerToken) =>
      afterReady(() => host.cancelWorkerSocketReservations(ownerToken)),
    bindProcessSocketPath: (params) => afterReady(() => host.bindProcessSocketPath(params)),
    commitSocketPath: (rollbackId) => afterReady(() => host.commitSocketPath(rollbackId)),
    rollbackSocketPath: (rollbackId) => afterReady(() => host.rollbackSocketPath(rollbackId)),
    connectProcessSocketPath: (params) => afterReady(() => host.connectProcessSocketPath(params)),
    registerPinTable: (tableId, sab) => afterReady(() => host.registerPinTable(tableId, sab)),
    unregisterPinTable: (tableId) => afterReady(() => host.unregisterPinTable(tableId)),
    onKernelStopped,
    onSocketLastFdClosed: (listener) => host.onLastFdClosed(socketDrops(listener)),
    onSocketLastRefDrop: (listener) => host.onLastRefDrop(socketDrops(listener)),
  };
}
