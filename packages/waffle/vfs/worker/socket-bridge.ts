import type { SocketKernelBridge } from "../../browser/net/socket-router.js"
import type { VfsWorkerHostClient } from "./host-client.js"

/** Wrap a `VfsWorkerHostClient` + readiness promise as the narrow `SocketKernelBridge`. */
export function createSocketKernelBridge(
  ready: Promise<void>,
  host: VfsWorkerHostClient,
  onKernelStopped: (listener: () => void) => () => boolean,
): SocketKernelBridge {
  const afterReady = async <T>(run: () => Promise<T>): Promise<T> => {
    await ready
    return run()
  }
  return {
    getProcessContext: (context) => afterReady(() => host.getProcessContext(context)),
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
    registerPinTable: (tableId, sab, drops) =>
      afterReady(() => host.registerPinTable(tableId, sab, drops)),
    unregisterPinTable: (tableId) => afterReady(() => host.unregisterPinTable(tableId)),
    onKernelStopped,
    // The kernel posts drop events for socket ends only.
    onSocketLastFdClosed: (listener) =>
      host.onLastFdClosed((drop, sequence) => listener(drop.endpointId, sequence)),
    onSocketLastRefDrop: (listener) =>
      host.onLastRefDrop((drop, sequence) => listener(drop.endpointId, sequence)),
  }
}
