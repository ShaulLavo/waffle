import { allocateSharedControl } from "../memory/allocator.ts";
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  Int32ArrayConstructor,
  reflectApply,
} from "../proc/intrinsics/core.ts";
import type { Resource } from "./descriptors.js";
import type { FileSystem } from "./filesystem.js";
import type { VfsIdentity as FilesystemIdentity } from "../vfs/runtime-bridge.js";
import { objectFreeze } from "../proc/intrinsics/core.js";

const atomicsOr = Atomics.or;
const bigintConstructor = BigInt;
const numberConstructor = Number;
const BigUint64ArrayConstructor = BigUint64Array;
const WeakMapConstructor = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;

type FileResource = Extract<Resource, { kind: "file" }>;
type DirectoryResource = Extract<Resource, { kind: "directory" }>;
type LockableResource = FileResource | DirectoryResource;

interface LocalOfd {
  readonly id: string;
  readonly originOwner: number;
  readonly originSeq: number;
  locked: boolean;
}
interface SharedOfdCells {
  readonly buffer: SharedArrayBuffer;
  readonly cells: Int32Array<SharedArrayBuffer>;
  readonly idPair: BigUint64Array<SharedArrayBuffer>;
  readonly identity: FilesystemIdentity;
}

const OFD_FLAG_LOCKED = 1;
const OFD_FLAG_ORIGIN_CLOSED = 2;

/** Int32 word indexes of one shared open-file-description cell buffer. */
const OfdCell = objectFreeze({
  /** In-flight lock operations. */
  IN_FLIGHT: 6,
  /** `OFD_FLAG_*` bits. */
  FLAGS: 7,
} as const);
const OFD_IN_FLIGHT_NONE = 0;
const OFD_ID_PAIR_UNSET = 0n;
const OFD_ID_PAIR_INDEX = 0;

const sharedOfds = new WeakMapConstructor<LockableResource, SharedOfdCells>();
const localOfds = new WeakMapConstructor<LockableResource, LocalOfd>();
let nextLocalOfdSeq = 1;

function getSharedOfd(resource: LockableResource): SharedOfdCells | undefined {
  return reflectApply(weakMapGet, sharedOfds, [resource]) as SharedOfdCells | undefined;
}

function getLocalOfd(resource: LockableResource): LocalOfd | undefined {
  return reflectApply(weakMapGet, localOfds, [resource]) as LocalOfd | undefined;
}

function formatOfdId(owner: number, seq: number): string {
  return `${owner}:${seq}`;
}

function packOfdPair(owner: number, seq: number): bigint {
  return (bigintConstructor(seq >>> 0) << 32n) | bigintConstructor(owner >>> 0);
}

function unpackOfdPair(packed: bigint): { readonly owner: number; readonly seq: number } | null {
  const seq = numberConstructor((packed >> 32n) & 0xffffffffn);
  if (seq === 0) return null;
  return { owner: numberConstructor(packed & 0xffffffffn), seq };
}

function initOfdCells(
  buffer: SharedArrayBuffer,
  resource: LockableResource,
  identity: FilesystemIdentity,
): { cells: Int32Array<SharedArrayBuffer>; idPair: BigUint64Array<SharedArrayBuffer> } {
  const cells = new Int32ArrayConstructor(buffer);
  const idPair = new BigUint64ArrayConstructor(buffer, 16, 1);
  const local = getLocalOfd(resource);
  const originOwner = local ? local.originOwner || identity.owner : identity.owner;
  const originSeq = local ? local.originSeq : nextLocalOfdSeq++;
  atomicsStore(idPair, OFD_ID_PAIR_INDEX, packOfdPair(originOwner, originSeq));
  atomicsStore(cells, OfdCell.IN_FLIGHT, OFD_IN_FLIGHT_NONE);
  if (local?.locked) atomicsStore(cells, OfdCell.FLAGS, OFD_FLAG_LOCKED);
  return { cells, idPair };
}

function sharedOfdId(shared: SharedOfdCells, sessionOwner: number): string {
  const existing = unpackOfdPair(atomicsLoad(shared.idPair, OFD_ID_PAIR_INDEX));
  if (existing) return formatOfdId(existing.owner, existing.seq);
  const owner = sessionOwner || shared.identity.owner;
  const seq = nextLocalOfdSeq++;
  const packed = packOfdPair(owner, seq);
  const prev = atomicsCompareExchange(shared.idPair, OFD_ID_PAIR_INDEX, OFD_ID_PAIR_UNSET, packed);
  const winner = unpackOfdPair(prev === OFD_ID_PAIR_UNSET ? packed : prev)!;
  return formatOfdId(winner.owner, winner.seq);
}

/** Return (and lazily assign) the open-file-description lock ID for a file or directory resource. */
export function resourceOfdId(resource: LockableResource, sessionOwner = 0): string {
  const shared = getSharedOfd(resource);
  if (shared) return sharedOfdId(shared, sessionOwner);
  let local = getLocalOfd(resource);
  if (!local) {
    const seq = nextLocalOfdSeq++;
    local = {
      id: formatOfdId(sessionOwner, seq),
      originOwner: sessionOwner,
      originSeq: seq,
      locked: false,
    };
    reflectApply(weakMapSet, localOfds, [resource, local]);
  }
  return local.id;
}

export function markResourceOfdLocked(resource: LockableResource, sessionOwner = 0): string {
  const id = resourceOfdId(resource, sessionOwner);
  const shared = getSharedOfd(resource);
  if (shared) {
    atomicsOr(shared.cells, OfdCell.FLAGS, OFD_FLAG_LOCKED);
    return id;
  }
  const local = getLocalOfd(resource);
  if (local) local.locked = true;
  return id;
}

function markOriginOfdClosed(resource: LockableResource): void {
  const shared = getSharedOfd(resource);
  if (shared) atomicsOr(shared.cells, OfdCell.FLAGS, OFD_FLAG_ORIGIN_CLOSED);
}

function resourceOfdLockState(
  resource: LockableResource,
): { readonly id: string; readonly shared: boolean; readonly inFlight: boolean } | undefined {
  const shared = getSharedOfd(resource);
  if (shared) {
    if ((atomicsLoad(shared.cells, OfdCell.FLAGS) & OFD_FLAG_LOCKED) === 0) return undefined;
    const pair = unpackOfdPair(atomicsLoad(shared.idPair, OFD_ID_PAIR_INDEX));
    if (!pair) return undefined;
    return {
      id: formatOfdId(pair.owner, pair.seq),
      shared: true,
      inFlight: atomicsLoad(shared.cells, OfdCell.IN_FLIGHT) > OFD_IN_FLIGHT_NONE,
    };
  }
  const local = getLocalOfd(resource);
  if (!local || !local.locked) return undefined;
  return { id: local.id, shared: false, inFlight: false };
}

/** Teardown helper shared by Wasi and fd-reopen for originating file/directory descriptions. */
export function releaseOriginOfd(fs: FileSystem, resource: LockableResource): void {
  markOriginOfdClosed(resource);
  const lock = resourceOfdLockState(resource);
  if (lock) fs.locks?.releaseOfd(resource.handle, lock.id, lock.inFlight);
  fs.release(resource.handle);
}

/** Promote a directory description so inherited copies share one OFD identity and lock lifetime. */
export function shareDirectoryOfd(
  resource: DirectoryResource,
  identity: FilesystemIdentity,
  buffer?: SharedArrayBuffer,
): SharedArrayBuffer {
  const existing = getSharedOfd(resource);
  if (existing) return existing.buffer;
  const shared = buffer ?? allocateSharedControl(32);
  const { cells, idPair } = buffer
    ? {
        cells: new Int32ArrayConstructor(shared),
        idPair: new BigUint64ArrayConstructor(shared, 16, 1),
      }
    : initOfdCells(shared, resource, identity);
  reflectApply(weakMapSet, sharedOfds, [resource, { buffer: shared, cells, idPair, identity }]);
  return shared;
}
