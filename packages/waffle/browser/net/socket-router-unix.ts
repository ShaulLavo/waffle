// `AF_UNIX` stream names: bind and connect by filesystem path (through the fs kernel) or by
// abstract name, and the wait for space in a full listener backlog.
import {
  EAGAIN,
  EBADF,
  ECANCELED,
  ECONNREFUSED,
  EINVAL,
  ENOBUFS,
} from "../../core/control/errno.js";
import type { PosixBoundSocketPath, PosixSocketKey } from "../../vfs/worker/protocol.js";
import type { ConnectResult, KernelSocketEndpoint } from "./endpoints.js";
import {
  BacklogOutcome,
  OpInterrupt,
  SocketCallResult,
  SocketState,
  type BacklogWait,
} from "./net-constants.js";
import { NET_DOMAIN_UNIX, type WireSockAddr } from "./socket-lane-layout.js";
import {
  interruptOf,
  isOpCancelled,
  type ActiveOpControl,
  type AttachedLane,
  type SocketOpServices,
} from "./socket-router-lane.js";
import { doneReply, mapFsError, restartReply, type ReplySpec } from "./socket-router-helpers.js";

export type UnixWireAddr = Extract<WireSockAddr, { readonly domain: typeof NET_DOMAIN_UNIX }>;

type BacklogListener = Extract<
  ConnectResult,
  { readonly kind: typeof SocketCallResult.BacklogFull }
>["listener"];

export async function bindUnix(
  services: SocketOpServices,
  lane: AttachedLane,
  endpoint: KernelSocketEndpoint,
  addr: UnixWireAddr,
): Promise<ReplySpec> {
  const { sockets, fs } = services;
  const path = addr.path;
  const isAbstract = addr.pathBytes ? addr.pathBytes[0] === 0 : path.charCodeAt(0) === 0;
  if (path.length === 0) return doneReply(EINVAL);
  if (isAbstract) {
    return doneReply(sockets.bindUnixAbstract(endpoint, path, addr.pathBytes));
  }
  if (addr.rawNonUtf8) return doneReply(EINVAL);
  if (endpoint.state !== SocketState.Unbound) return doneReply(EINVAL);
  if (!sockets.namespace.reservePathListener()) return doneReply(ENOBUFS);
  const ctx = lane.activeContext;
  let bound: PosixBoundSocketPath;
  try {
    bound = await fs.bindProcessSocketPath({
      contextKey: ctx.contextKey,
      contextIncarnation: ctx.contextIncarnation,
      path,
    });
  } catch (error) {
    sockets.namespace.releasePathListener();
    return doneReply(mapFsError(error));
  }
  const errno = sockets.bindUnixPath(
    endpoint,
    { rootIno: bound.rootIno, mountKey: bound.mountKey, ino: bound.ino },
    path,
  );
  if (errno !== 0) {
    await fs.rollbackSocketPath(bound.rollbackId).catch(() => {});
    return doneReply(errno);
  }
  await fs.commitSocketPath(bound.rollbackId).catch(() => {});
  return doneReply(0);
}

export async function connectUnix(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  endpoint: KernelSocketEndpoint,
  addr: UnixWireAddr,
  nonBlock: boolean,
): Promise<ReplySpec> {
  const path = addr.path;
  if (path.length === 0) return doneReply(EINVAL);
  if (endpoint.fdsClosed) return doneReply(EBADF);
  if (lane.detached) return doneReply(ECANCELED);
  if (isOpCancelled(lane, control)) return restartReply(true);
  const isAbstract = addr.pathBytes ? addr.pathBytes[0] === 0 : path.charCodeAt(0) === 0;
  if (!isAbstract && addr.rawNonUtf8) return doneReply(EINVAL);
  let resolvedKey: PosixSocketKey | undefined;
  if (!isAbstract) {
    if (endpoint.state !== SocketState.Unbound && endpoint.state !== SocketState.Bound) {
      const probe = services.sockets.connectUnixAbstract(endpoint, "\0x");
      return doneReply(probe.kind === SocketCallResult.Error ? probe.errno : EINVAL);
    }
    const ctx = lane.activeContext;
    try {
      resolvedKey = await services.fs.connectProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path,
      });
    } catch (error) {
      return doneReply(mapFsError(error));
    }
  }
  return connectUnixLoop(services, lane, control, endpoint, addr, resolvedKey, nonBlock);
}

async function connectUnixLoop(
  services: SocketOpServices,
  lane: AttachedLane,
  control: ActiveOpControl,
  endpoint: KernelSocketEndpoint,
  addr: UnixWireAddr,
  resolvedKey: PosixSocketKey | undefined,
  nonBlock: boolean,
): Promise<ReplySpec> {
  for (;;) {
    if (endpoint.fdsClosed) return doneReply(EBADF);
    if (lane.detached) return doneReply(ECANCELED);
    if (isOpCancelled(lane, control)) return restartReply(true);
    const res: ConnectResult = resolvedKey
      ? services.sockets.connectUnixPath(endpoint, resolvedKey, addr.path)
      : services.sockets.connectUnixAbstract(endpoint, addr.path, addr.pathBytes);
    if (res.kind === SocketState.Connected) return doneReply(0);
    if (res.kind === SocketCallResult.Error) return doneReply(res.errno);
    if (res.kind !== SocketCallResult.BacklogFull) return doneReply(EAGAIN);
    if (nonBlock) return doneReply(EAGAIN);
    const waitOutcome = await waitBacklogSlot(lane, control, endpoint, res.listener);
    if (waitOutcome === BacklogOutcome.Ebadf) return doneReply(EBADF);
    if (waitOutcome === BacklogOutcome.Closed) return doneReply(ECONNREFUSED);
    if (waitOutcome === OpInterrupt.Cancelled) return restartReply(true);
    if (waitOutcome === OpInterrupt.Detached) return doneReply(ECANCELED);
  }
}

function waitBacklogSlot(
  lane: AttachedLane,
  control: ActiveOpControl,
  endpoint: KernelSocketEndpoint,
  listener: BacklogListener,
): Promise<BacklogWait> {
  if (endpoint.fdsClosed) return Promise.resolve(BacklogOutcome.Ebadf);
  if (lane.detached) return Promise.resolve(OpInterrupt.Detached);
  if (isOpCancelled(lane, control)) return Promise.resolve(OpInterrupt.Cancelled);
  const deferred = Promise.withResolvers<BacklogWait>();
  let settled = false;
  const finish = (outcome: BacklogWait) => {
    if (settled) return;
    settled = true;
    control.onCancel = undefined;
    unpark();
    deferred.resolve(outcome);
  };
  const unpark = endpoint.parkOnBacklogListener(listener, (outcome) => finish(outcome));
  control.onCancel = () => finish(interruptOf(lane));
  if (isOpCancelled(lane, control)) finish(interruptOf(lane));
  return deferred.promise;
}
