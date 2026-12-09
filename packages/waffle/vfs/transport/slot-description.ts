import type { WasiGrantRequest } from "../../core/filesystem.js";
import { decodePathBytes, encodePathBytes } from "../../core/path-bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { SlotGrant } from "../kernel/grant.js";
import type { SlotDescription } from "../kernel/ofd.js";
import type { SlotKindValue } from "../kernel/slot-table.js";
import { OpenFlagBit } from "./lane-layout.js";

/** Fixed head of a `DESCRIBE_SLOT` / `NARROW_GRANT` reply payload; the preopen name follows. */
const DescriptionLayout = {
  BASE: 0,
  INHERITING: 8,
  INCARNATION: 16,
  ENDPOINT: 20,
  KIND: 24,
  FLAGS: 28,
  ACCESS: 32,
  BYTES: 36,
} as const;

const DescriptionFlag = {
  CLOEXEC: 1,
  PREOPEN: 2,
} as const;

/** Encode `description` into `dst` and return the payload length; `res` carries the generation. */
export function encodeSlotDescription(description: SlotDescription, dst: Uint8Array): number {
  const preopen = description.grant.preopen;
  const name = preopen === undefined ? undefined : encodePathBytes(preopen);
  const length = DescriptionLayout.BYTES + (name?.byteLength ?? 0);
  if (length > dst.byteLength) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Preopen name exceeds the reply payload");
  }
  const view = new DataView(dst.buffer, dst.byteOffset, DescriptionLayout.BYTES);
  view.setBigUint64(DescriptionLayout.BASE, description.grant.base, true);
  view.setBigUint64(DescriptionLayout.INHERITING, description.grant.inheriting, true);
  view.setUint32(DescriptionLayout.INCARNATION, description.slotIncarnation, true);
  view.setUint32(DescriptionLayout.ENDPOINT, description.endpointId, true);
  view.setUint32(DescriptionLayout.KIND, description.kind, true);
  let flags = 0;
  if (description.cloexec) flags |= DescriptionFlag.CLOEXEC;
  if (name) flags |= DescriptionFlag.PREOPEN;
  view.setUint32(DescriptionLayout.FLAGS, flags, true);
  view.setUint32(DescriptionLayout.ACCESS, description.access, true);
  if (name) dst.set(name, DescriptionLayout.BYTES);
  return length;
}

/** Decode a `DESCRIBE_SLOT` / `NARROW_GRANT` reply for slot `fd`. */
export function decodeSlotDescription(
  fd: number,
  generation: bigint,
  payload: Uint8Array,
): SlotDescription {
  if (payload.byteLength < DescriptionLayout.BYTES) {
    throw new VfsErrnoError(Errno.EIO, "Truncated slot description");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, DescriptionLayout.BYTES);
  const flags = view.getUint32(DescriptionLayout.FLAGS, true);
  const grant: SlotGrant = {
    base: view.getBigUint64(DescriptionLayout.BASE, true),
    inheriting: view.getBigUint64(DescriptionLayout.INHERITING, true),
    ...((flags & DescriptionFlag.PREOPEN) === 0
      ? {}
      : { preopen: decodePathBytes(payload.subarray(DescriptionLayout.BYTES)) }),
  };
  return {
    fd,
    generation: Number(BigInt.asIntN(32, generation)),
    slotIncarnation: view.getUint32(DescriptionLayout.INCARNATION, true),
    kind: view.getUint32(DescriptionLayout.KIND, true) as SlotKindValue,
    endpointId: view.getUint32(DescriptionLayout.ENDPOINT, true),
    cloexec: (flags & DescriptionFlag.CLOEXEC) !== 0,
    access: view.getUint32(DescriptionLayout.ACCESS, true),
    grant,
  };
}

/** A WASI `path_open` rights request that prefixes an `OPENAT` path (`OpenFlagBit.WASI_GRANT`). */
const GrantRequestLayout = {
  BASE: 0,
  INHERITING: 8,
  BYTES: 16,
} as const;

/** `OPENAT` flag bits for `grant`: `WASI_GRANT` when a rights request is carried. */
export function grantOpenFlag(grant: WasiGrantRequest | undefined): number {
  return grant === undefined ? 0 : OpenFlagBit.WASI_GRANT;
}

/** The `OPENAT` payload for `path`, prefixed with `grant` when one is carried. */
export function grantOpenPayload(
  grant: WasiGrantRequest | undefined,
  path: Uint8Array,
): Uint8Array {
  if (grant === undefined) return path;
  const out = new Uint8Array(GrantRequestLayout.BYTES + path.byteLength);
  const view = new DataView(out.buffer);
  view.setBigUint64(GrantRequestLayout.BASE, BigInt.asUintN(64, grant.base), true);
  view.setBigUint64(GrantRequestLayout.INHERITING, BigInt.asUintN(64, grant.inheriting), true);
  out.set(path, GrantRequestLayout.BYTES);
  return out;
}

/** Split a `WASI_GRANT` `OPENAT` payload into its rights request and the path bytes. */
export function takeGrantOpenPayload(payload: Uint8Array): {
  readonly grant: WasiGrantRequest;
  readonly path: Uint8Array;
} {
  if (payload.byteLength < GrantRequestLayout.BYTES) {
    throw new VfsErrnoError(Errno.EINVAL, "WASI_GRANT open without a rights request");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, GrantRequestLayout.BYTES);
  return {
    grant: {
      base: view.getBigUint64(GrantRequestLayout.BASE, true),
      inheriting: view.getBigUint64(GrantRequestLayout.INHERITING, true),
    },
    path: payload.subarray(GrantRequestLayout.BYTES),
  };
}
