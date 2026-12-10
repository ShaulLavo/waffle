import {
  FilesystemError,
  type AdoptedSlot,
  type DescriptorControl,
  type FileHandle,
  type FileStat,
  type KernelBinding,
  type CursorPublisher,
  type KernelEndpoint,
  type LockWaitControl,
  type SlotCacheSnapshot,
  type SlotGrantView,
} from "../../core/filesystem.js";
import { EBADF } from "../../core/control/errno.js";
import { allocateSharedControl } from "../../memory/allocator.ts";
import { NodeKinds } from "../../core/node-kinds.js";
import { SLOT_CLOSED } from "../../core/slot-closed.js";
import { SlotKind } from "../../core/slot-kind.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { FD_FLAG_CLOEXEC, type GenerationStep, type SlotDescription } from "../kernel/ofd.js";
import type { SharedSlotSnapshot, SlotKindValue } from "../kernel/slot-table.js";
import type { GrantRequirement } from "../transport/grant-requirements.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { laneCanBlock } from "../transport/guest-client-encoding.js";
import { FcntlFdCmd } from "../transport/lane-layout.js";
import {
  describeSlot,
  dup2Slot,
  dupSlot,
  installEndpointSlot,
  installPipeSlots,
  narrowSlotGrant,
  parkSlot,
  reserveSlot,
  unpackGenerationStep,
} from "../transport/slot-description.js";
import { posixToWasiErrno } from "./errno-map.js";

/** Node kind of an endpoint slot's handle; its stream serves I/O and stat, never this adapter. */
const ENDPOINT_NODE_KIND = NodeKinds.FILE;

function toSlotCacheSnapshot(snapshot: SharedSlotSnapshot): SlotCacheSnapshot {
  return {
    generation: snapshot.generation,
    descId: snapshot.descId,
    slotIncarnation: snapshot.slotIncarnation,
    slotKind: snapshot.kind,
    endpointId: snapshot.endpointId,
    cloexec: snapshot.cloexec,
    nonBlock: snapshot.nonBlock,
    datagram: snapshot.datagram,
    access: snapshot.access,
  };
}

function toGrantView(description: SlotDescription): SlotGrantView {
  return {
    generation: description.generation,
    descId: description.descId,
    slotIncarnation: description.slotIncarnation,
    cloexec: description.cloexec,
    datagram: description.datagram,
    access: description.access,
    rightsBase: description.grant.base,
    rightsInheriting: description.grant.inheriting,
    ...(description.grant.preopen === undefined ? {} : { preopen: description.grant.preopen }),
  };
}

/** A kernel slot call's result, or its failure as a negative WASI errno. */
function slotCall<T>(call: () => T): T | number {
  try {
    return call();
  } catch (err) {
    if (err instanceof VfsErrnoError) return -posixToWasiErrno(err.errno);
    throw err;
  }
}

/** The adapter node kind a described slot's handle takes. */
/**
 * Settle the lane's attach before a slot read, as the calling guest's own waits end: a signal its
 * image claims fails the call with `EINTR`. False when the owner was lost or a newer attach won.
 */
function settleAttach(client: VfsGuestClient, wait: LockWaitControl | undefined): boolean {
  try {
    return client.settleAttachSync(wait);
  } catch (error) {
    if (error instanceof VfsErrnoError) throw new FilesystemError(posixToWasiErrno(error.errno));
    throw error;
  }
}

function describedNodeKind(description: SlotDescription): FileStat["kind"] {
  if (description.kind === SlotKind.SOCKET) return NodeKinds.SOCKET;
  if (description.kind !== SlotKind.VFS) return ENDPOINT_NODE_KIND;
  return description.directory ? NodeKinds.DIRECTORY : NodeKinds.FILE;
}

interface OpenHandleInfo {
  readonly fd: number;
  readonly nodeKind: FileStat["kind"];
  readonly refCount: number;
  readonly slotIncarnation: number | undefined;
  readonly description?: SlotDescription | undefined;
  readonly flagStep?: GenerationStep | undefined;
}

/** The adapter's handle records, as the descriptor control reads and changes them. */
export interface VfsDescriptorControlHost {
  inspectOpenHandle(handle: FileHandle): OpenHandleInfo | undefined;
  noteFlagStep(handle: FileHandle, step: GenerationStep): void;
  retainOpenHandle(handle: FileHandle): void;
  releaseOpenHandle(handle: FileHandle): void;
  releaseOpenHandles(handles: readonly FileHandle[]): void;
  discardOpenHandle(handle: FileHandle): void;
  /** Mark where a Phase 1 fork child's records start. */
  enterForkChild(): void;
  /** Forget every record since the innermost fork child's mark, without closing its slot. */
  exitForkChild(): void;
  /** A fresh record for kernel fd `fd`, which `description` describes when given. */
  adoptDuplicatedFd(
    fd: number,
    nodeKind: FileStat["kind"],
    description?: SlotDescription,
  ): FileHandle;
  /** Re-point `handle`'s record at kernel fd `fd`, which `description` describes. */
  moveOpenHandle(handle: FileHandle, fd: number, description: SlotDescription): void;
  /**
   * The kernel holds the endpoint of `handle`'s slot (a pipe end's ring or a terminal's hold) for
   * this lane: a close of the handle that the kernel says releases it here runs `release`.
   */
  holdEndpoint(handle: FileHandle, release: () => void): void;
  /** The endpoint release `handle` holds, if any. */
  endpointHold(handle: FileHandle): (() => void) | undefined;
  /** Where this lane publishes synthetic files' shared cursors, if anything serves them. */
  cursorPublisher(): CursorPublisher | undefined;
}

/** The id `endpoint`'s shared cursor is published under, when it has one and the lane publishes. */
function publishedCursor(
  host: VfsDescriptorControlHost,
  endpoint: KernelEndpoint,
): string | undefined {
  const publisher = host.cursorPublisher();
  if (!publisher || !endpoint.shareCursor) return undefined;
  return publisher.post(endpoint.shareCursor(allocateSharedControl));
}

/** Install `endpoint`'s slot; a refused install withdraws the cursor posted for it. */
function installWithCursor(
  host: VfsDescriptorControlHost,
  endpoint: KernelEndpoint,
  install: (cursor: string | undefined) => SlotDescription,
): SlotDescription {
  const cursor = publishedCursor(host, endpoint);
  if (cursor === undefined) return install(undefined);
  try {
    return install(cursor);
  } catch (error) {
    host.cursorPublisher()?.withdraw(cursor);
    throw error;
  }
}

/**
 * Tie `endpoint`'s reference to `binding`'s handle when the install handed it to the kernel: the
 * reply marks the slot `relay` once the kernel holds a pipe end's ring or a terminal's hold.
 */
function holdInstalledEndpoint(
  host: VfsDescriptorControlHost,
  endpoint: KernelEndpoint | undefined,
  description: SlotDescription,
  binding: KernelBinding,
): KernelBinding {
  if (description.relay && endpoint?.hold) host.holdEndpoint(binding.handle, endpoint.hold());
  return binding;
}

/** A terminal endpoint that hands the kernel its hold as it installs. */
function heldTerminal(endpoint: KernelEndpoint): boolean {
  return endpoint.slotKind === SlotKind.TTY && endpoint.hold !== undefined;
}

/** A copy of `source`'s handle names the same held endpoint. */
function shareEndpointHold(
  host: VfsDescriptorControlHost,
  source: FileHandle,
  binding: KernelBinding,
): KernelBinding {
  const hold = host.endpointHold(source);
  if (hold) host.holdEndpoint(binding.handle, hold);
  return binding;
}

function liveSnapshot(
  client: VfsGuestClient,
  fd: number,
  expectedIncarnation?: number,
): SlotCacheSnapshot | undefined {
  const status = client.readSlotStatus(fd);
  if (status === undefined || status === SLOT_CLOSED) return undefined;
  if (
    expectedIncarnation !== undefined &&
    expectedIncarnation !== 0 &&
    status.slotIncarnation !== expectedIncarnation
  ) {
    return undefined;
  }
  return toSlotCacheSnapshot(status);
}

export function createVfsDescriptorControl(
  client: VfsGuestClient,
  host: VfsDescriptorControlHost,
): DescriptorControl {
  const bindingFor = (
    handle: FileHandle,
    fd: number,
    expectedIncarnation?: number,
    description?: SlotDescription,
  ): KernelBinding => ({
    handle,
    kernelFd: fd,
    snapshot: liveSnapshot(client, fd, expectedIncarnation ?? description?.slotIncarnation),
    ...(description === undefined ? {} : { grant: toGrantView(description) }),
  });
  const described = (description: SlotDescription, nodeKind: FileStat["kind"]): KernelBinding =>
    bindingFor(
      host.adoptDuplicatedFd(description.fd, nodeKind, description),
      description.fd,
      undefined,
      description,
    );
  return {
    inspectHandle: (handle) => {
      const info = host.inspectOpenHandle(handle);
      return info ? bindingFor(handle, info.fd, info.slotIncarnation, info.description) : undefined;
    },
    withGrantRights: (checks, run) => {
      let requirements: readonly GrantRequirement[] = [];
      for (let i = 0; i < checks.length; i++) {
        const { handle, right, anyOf } = checks[i]!;
        const info = host.inspectOpenHandle(handle);
        if (!info) continue;
        const incarnation = info.slotIncarnation ?? 0;
        requirements = requirements.concat({
          fd: info.fd,
          incarnation,
          right,
          anyOf: anyOf === true,
        });
      }
      return requirements.length === 0 ? run() : client.withGrantRights(requirements, run);
    },
    retainHandle: (handle) => host.retainOpenHandle(handle),
    releaseHandle: (handle) => host.releaseOpenHandle(handle),
    releaseHandles: (handles) => host.releaseOpenHandles(handles),
    dupHandle: (srcHandle, cloexec, options) => {
      const src = host.inspectOpenHandle(srcHandle);
      if (!src) return -EBADF;
      return slotCall(() => {
        const description = dupSlot(client, src.fd, {
          cloexec,
          expectedSrcIncarnation: options?.expectedSrcIncarnation ?? src.slotIncarnation,
          attenuateWasiBase: options?.attenuateWasiRights,
          minFd: options?.minFd,
        });
        return shareEndpointHold(host, srcHandle, described(description, src.nodeKind));
      });
    },
    placeHandle: (srcHandle, target, options) => {
      const src = host.inspectOpenHandle(srcHandle);
      if (!src) return -EBADF;
      return slotCall(() => {
        const replacedHold =
          options.replaced === undefined ? undefined : host.endpointHold(options.replaced);
        const description = dup2Slot(client, src.fd, target, {
          cloexec: options.cloexec,
          move: options.move,
          expectedSrcIncarnation: src.slotIncarnation,
          replacedHold,
        });
        // The replaced slot is gone: forget its record before a record names the new one.
        if (options.replaced !== undefined) host.discardOpenHandle(options.replaced);
        if (!options.move)
          return shareEndpointHold(host, srcHandle, described(description, src.nodeKind));
        host.moveOpenHandle(srcHandle, target, description);
        return bindingFor(srcHandle, target, undefined, description);
      });
    },
    installEndpoint: (endpoint, grant, cloexec, targetFd) =>
      slotCall(() => {
        const description = installWithCursor(host, endpoint, (cursor) =>
          installEndpointSlot(client, {
            kind: endpoint.slotKind as SlotKindValue,
            endpointId: endpoint.endpointId,
            secondary: endpoint.secondary,
            cloexec,
            grant,
            ...(targetFd === undefined ? {} : { targetFd }),
            ...(endpoint.ring === undefined ? {} : { ring: endpoint.ring }),
            ...(heldTerminal(endpoint) ? { held: true } : {}),
            ...(endpoint.viaCtty ? { viaCtty: true } : {}),
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        const binding = described(description, ENDPOINT_NODE_KIND);
        return holdInstalledEndpoint(host, endpoint, description, binding);
      }),
    installPipe: (readBase, writeBase, cloexec, ends) =>
      slotCall(() => {
        const read = ends?.[0].ring;
        const write = ends?.[1].ring;
        const rings = read && write ? ([read, write] as const) : undefined;
        const slots = installPipeSlots(client, readBase, writeBase, cloexec, rings);
        return [
          holdInstalledEndpoint(host, ends?.[0], slots[0], described(slots[0], ENDPOINT_NODE_KIND)),
          holdInstalledEndpoint(host, ends?.[1], slots[1], described(slots[1], ENDPOINT_NODE_KIND)),
        ] as const;
      }),
    slotOccupied: (fd, wait) => {
      let status = client.readSlotStatus(fd);
      // Before the owner acknowledges the lane's attach its slot table reads nothing: wait for the
      // acknowledgement, as any request would, and read again. The acknowledgement can land between
      // the read and the wait, so an empty read always settles rather than first asking whether
      // the attach is still pending.
      if (status === undefined && settleAttach(client, wait)) {
        status = client.readSlotStatus(fd);
      }
      return status !== undefined && status !== SLOT_CLOSED;
    },
    listSlots: (wait) => {
      // As in `slotOccupied`: the slot table reads nothing until the attach is acknowledged, and
      // settling returns at once when it already is.
      settleAttach(client, wait);
      return client.listSlots();
    },
    adoptSlot: (fd) =>
      slotCall((): AdoptedSlot => {
        const description = describeSlot(client, fd);
        return {
          binding: described(description, describedNodeKind(description)),
          slotKind: description.kind,
          endpointId: description.endpointId,
          directory: description.directory,
          append: description.append,
          relay: description.relay,
          directoryWake: description.directoryWake,
          viaCtty: description.viaCtty,
        };
      }),
    closeSlot: (fd) => {
      try {
        client.closeFdSync(fd);
        return true;
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.EBADF) return false;
        throw err;
      }
    },
    parkHandle: (handle) => {
      const src = host.inspectOpenHandle(handle);
      if (!src) return -EBADF;
      return slotCall(() => {
        const description = parkSlot(client, src.fd, src.slotIncarnation ?? 0);
        host.moveOpenHandle(handle, description.fd, description);
        return 0;
      });
    },
    reserveFd: (fd) => {
      const reserved = slotCall(() => reserveSlot(client, fd));
      return typeof reserved === "number" ? -reserved : 0;
    },
    adoptKernelFd: (kernelFd, nodeKind) => {
      const handle = host.adoptDuplicatedFd(kernelFd, nodeKind);
      return bindingFor(handle, kernelFd);
    },
    discardHandle: (handle) => host.discardOpenHandle(handle),
    enterForkChild: () => host.enterForkChild(),
    exitForkChild: () => host.exitForkChild(),
    slotGeneration: (kernelFd) => client.slotGeneration(kernelFd),
    canBlock: () => laneCanBlock(client.view.ctrl),
    readSlot: (handle) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return SLOT_CLOSED;
      const status = client.readSlotStatus(info.fd);
      if (status === undefined || status === SLOT_CLOSED) return status;
      if (
        info.slotIncarnation !== undefined &&
        info.slotIncarnation !== 0 &&
        status.slotIncarnation !== info.slotIncarnation
      ) {
        return SLOT_CLOSED;
      }
      return toSlotCacheSnapshot(status);
    },
    pinSlot: (handle, requiredAccess = 0) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return undefined;
      const snapshot = client.pinSlot(info.fd, undefined, requiredAccess, info.slotIncarnation);
      if (!snapshot) return undefined;
      return toSlotCacheSnapshot(snapshot);
    },
    unpinSlot: () => {
      client.unpinSlot();
    },
    getCloexec: (handle) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return undefined;
      try {
        return (Number(client.fcntlFdSync(info.fd, FcntlFdCmd.F_GETFD)) & FD_FLAG_CLOEXEC) !== 0;
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.EBADF) return undefined;
        throw err;
      }
    },
    setCloexec: (handle, cloexec) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return EBADF;
      try {
        const res = client.fcntlFdSync(
          info.fd,
          FcntlFdCmd.F_SETFD,
          cloexec ? BigInt(FD_FLAG_CLOEXEC) : 0n,
          info.slotIncarnation ?? 0,
        );
        host.noteFlagStep(handle, unpackGenerationStep(res));
        return 0;
      } catch (err) {
        if (err instanceof VfsErrnoError) return posixToWasiErrno(err.errno);
        throw err;
      }
    },
    flagStep: (handle) => host.inspectOpenHandle(handle)?.flagStep,
    describeGrant: (handle) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return -EBADF;
      return slotCall(() => toGrantView(describeSlot(client, info.fd, info.slotIncarnation ?? 0)));
    },
    narrowGrant: (handle, base, inheriting, options) => {
      const info = host.inspectOpenHandle(handle);
      if (!info) return -EBADF;
      return slotCall(() =>
        toGrantView(
          narrowSlotGrant(client, info.fd, base, inheriting, info.slotIncarnation ?? 0, options),
        ),
      );
    },
  };
}
