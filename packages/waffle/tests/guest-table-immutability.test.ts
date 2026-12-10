import { expect, test } from "bun:test";
import { DeviceEndpoint } from "../core/descriptors.js";
import { NodeKinds } from "../core/node-kinds.js";
import { TtyDeviceKind } from "../core/filesystem.js";
import { OpenAccess } from "../core/open-access.js";
import { OwnerState, RevocationState } from "../core/shared-fs-cells.js";
import { SyntheticKind, SyntheticName } from "../core/synthetic-names.js";
import { PipeDirection } from "../core/slot-kind.js";
import { GroupPlan } from "../memory/reservations.js";
import { SharedMemoryRefusalKind } from "../memory/shared-memory-refusal.js";
import { FilesystemWait } from "../proc/abi/poll.js";
import { GraphicsMessage } from "../browser/display/protocol.js";
import { NetRequestType } from "../browser/net/protocol.js";
import { GuestCommand, ThreadResultKind } from "../thread/protocol.js";
import { OutputStream } from "../browser/worker/process-bindings.js";
import { GuestWatchReadKind } from "../core/guest-watch.js";
import { PosixTeardownKind } from "../browser/worker/stdio.js";
import { RowPublishKind } from "../proc/directory.js";
import { WorkspaceBusy } from "../vfs/diskfs/workspace-lock.js";
import { RingBindKind } from "../proc/pipe/ring.js";
import { UntransferableReason } from "../proc/owner/attachment.js";
import { ObservationSourceKind, ProgramLoadKind } from "../proc/types.js";
import { OfdResourceKind } from "../vfs/kernel/ofd.js";
import { restoreInodeMetadata } from "../vfs/permissions.js";
import { SignalDispatchKind } from "../core/control/signal-restart.js";
import { WatchBatchKind, WatchDrainKind } from "../core/watch-batch-kind.js";
import { Errno } from "../vfs/errno.js";
import { GrantTarget } from "../vfs/kernel/grant.js";
import { PollEvent } from "../vfs/kernel/readiness.js";
import { SlotAccess, SlotKind } from "../vfs/kernel/slot-table.js";
import { StageGuestFdFlag } from "../vfs/kernel/staged-open.js";
import {
  AuthorityOpcode,
  DoorbellState,
  EndpointInstallFlag,
  FcntlFdCmd,
  FcntlLockCmd,
  FrameEof,
  FtruncateFlagBit,
  GrantRequirementWord,
  IdentityCounter,
  LaneCancel,
  LaneState,
  NarrowGrantFlag,
  openAccessFlags,
  OpenFlagBit,
  ProbeStatus,
  RenameFlagBit,
  ReplyFlagBit,
  SpawnFdsFlagBit,
  StageContextFlagBit,
  StatFlagBit,
  VfsOpcode,
} from "../vfs/transport/lane-layout.js";
import { LaneAdmission } from "../vfs/worker/host-client.js";
import { LockStyle } from "../vfs/locks.js";
import {
  DriverKind,
  MutationKind,
  RootBinding,
  StorageBackend,
  WatchChangeKind,
} from "../vfs/types.js";
import { CachedStatKind } from "../vfs/wasi/handle-records.js";
import { KernelRequestType, RemoteMethod, RemoteValueKind } from "../vfs/worker/protocol.js";

// Guest JavaScript shares the Worker realm and can import any module the runtime loads, so a table
// that runtime code branches on must refuse writes, new keys and deletes.
const TABLES: Readonly<Record<string, object>> = {
  NodeKinds,
  OpenAccess,
  SyntheticName,
  SyntheticKind,
  OutputStream,
  UntransferableReason,
  ObservationSourceKind,
  OfdResourceKind,
  MutationKind,
  WatchChangeKind,
  CachedStatKind,
  RemoteMethod,
  KernelRequestType,
  OwnerState,
  RevocationState,
  IdentityCounter,
  LaneCancel,
  FrameEof,
  DriverKind,
  LockStyle,
  StorageBackend,
  TtyDeviceKind,
  SharedMemoryRefusalKind,
  GroupPlan,
  FilesystemWait,
  RootBinding,
  RingBindKind,
  AuthorityOpcode,
  DoorbellState,
  FcntlFdCmd,
  FcntlLockCmd,
  FtruncateFlagBit,
  GrantRequirementWord,
  LaneState,
  NarrowGrantFlag,
  OpenFlagBit,
  ProbeStatus,
  RenameFlagBit,
  ReplyFlagBit,
  SpawnFdsFlagBit,
  StageContextFlagBit,
  StatFlagBit,
  VfsOpcode,
  Errno,
  GrantTarget,
  PollEvent,
  SlotAccess,
  StageGuestFdFlag,
  LaneAdmission,
  WatchBatchKind,
  SignalDispatchKind,
  VfsSlotKind: SlotKind,
  DeviceEndpoint,
  EndpointInstallFlag,
  PipeDirection,
  WatchDrainKind,
  RemoteValueKind,
  NetRequestType,
  GraphicsMessage,
  GuestCommand,
  ThreadResultKind,
  GuestWatchReadKind,
  PosixTeardownKind,
  RowPublishKind,
  ProgramLoadKind,
  WorkspaceBusy,
};

for (const [name, table] of Object.entries(TABLES)) {
  test(`${name} refuses guest writes`, () => {
    expect(Object.isFrozen(table)).toBe(true);
    const guest = table as Record<string, unknown>;
    const [key] = Object.keys(guest);
    expect(key).toBeDefined();
    expect(() => {
      guest[key!] = "hijacked";
    }).toThrow(TypeError);
    expect(() => {
      guest.INJECTED = 1;
    }).toThrow(TypeError);
    expect(() => {
      delete guest[key!];
    }).toThrow(TypeError);
  });
}

test("a rejected write leaves the runtime's decisions unchanged", () => {
  for (const table of [OpenAccess, NodeKinds] as Record<string, unknown>[]) {
    for (const key of Object.keys(table)) {
      try {
        table[key] = "hijacked";
      } catch {
        // Frozen: the write throws, which is the expected outcome.
      }
    }
  }
  expect(openAccessFlags(OpenAccess.READ)).toBe(OpenFlagBit.READ);
  expect(openAccessFlags(OpenAccess.WRITE)).toBe(OpenFlagBit.WRITE);
  expect(openAccessFlags(OpenAccess.READWRITE)).toBe(OpenFlagBit.READ | OpenFlagBit.WRITE);
  expect(openAccessFlags(OpenAccess.SEARCH)).toBe(OpenFlagBit.SEARCH);
  const meta = {
    mode: 0o644,
    uid: 0,
    gid: 0,
    atimeNs: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
    inodeSeal: false,
    treeSeal: true,
  };
  const node = { ...meta, kind: NodeKinds.FILE, inodeSealed: false, treeSealed: false };
  expect(() => restoreInodeMetadata(node, meta)).toThrow("treeSeal is only valid on directories");
  const directory = { ...node, kind: NodeKinds.DIRECTORY };
  restoreInodeMetadata(directory, meta);
  expect(directory.treeSealed).toBe(true);
});
