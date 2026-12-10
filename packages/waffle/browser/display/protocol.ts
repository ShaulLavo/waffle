import { objectFreeze } from "../../proc/intrinsics/core.js";
import { EINVAL, ENOMEM, EPIPE } from "../../core/control/errno.js";

/** Cloneable launch authority. Never supplied by a guest or inherited by its children. */
export interface GraphicsConnection {
  readonly port: MessagePort;
  readonly gpu: boolean;
  /** Launch-wide revocation remains observable before any open message is delivered. */
  readonly revocation: SharedArrayBuffer;
  readonly surfaces: readonly { readonly id: number; readonly info: SharedArrayBuffer }[];
  readonly commandBytes: number;
  readonly completionBytes: number;
}
export interface GraphicsGrant {
  readonly connection: GraphicsConnection;
  /** Logical revocation is synchronous; retirement joins readers and healthy service cleanup. */
  dispose(): void;
  retired(): Promise<void>;
}
/** The `type` of each message a guest posts on its graphics connection port. */
export const GraphicsMessage = objectFreeze({ OPEN: "open", CLOSE: "close" } as const);

export interface GraphicsOpen {
  readonly type: typeof GraphicsMessage.OPEN;
  readonly id: number;
  readonly control: SharedArrayBuffer;
  readonly commands: SharedArrayBuffer;
  readonly replies: SharedArrayBuffer;
  readonly arena: SharedArrayBuffer;
}

/** Int32 cells of `GraphicsConnection.revocation`; the page sets the flag once and never clears it. */
export const GrantRevocation = Object.freeze({
  flag: 0,
  /** Value stored in `flag` once the grant is revoked. */
  revoked: 1,
});

/** Int32 cells of `GraphicsOpen.control`. */
export const OpenControl = Object.freeze({
  /** 0 while opening, `OpenStatus.open` once serving, then a negative errno. */
  status: 0,
  /** Terminal reason selected by whichever side closes first. */
  reason: 1,
});
export const OpenStatus = Object.freeze({ pending: 0, open: 1 });
/** Byte length of `GraphicsOpen.control`. */
export const OPEN_CONTROL_BYTES = 64;
/** Live graphics connections any one owner admits; each holds two rings and a 1 MiB payload arena. */
export const GPU_CONNECTION_LIMIT = 8;
/** Surfaces the page display and the GPU service each track; bounds their per-surface state. */
export const GPU_SURFACE_LIMIT = 16;

/** Int32 cells of a surface's published info; `version` is a seqlock (odd while writing). */
export const SurfaceInfoCell = Object.freeze({
  version: 0,
  width: 1,
  height: 2,
  scale: 3,
  flags: 4,
});
export const SURFACE_INFO_VERSION_STEP = 1;
/** Bits of `SurfaceInfoCell.flags`. */
export const SurfaceFlag = Object.freeze({ visible: 1, focused: 2 });

/** Terminal reasons: one nonzero u32 selected once per connection, shared by the page and service. */
export const GPU_TERMINAL = Object.freeze({
  closed: 1,
  protocol: 2,
  resource: 3,
  revoked: 4,
  service: 5,
});
/** Negative errnos an open reports: resource exhaustion, a terminal reason, or an invalid request. */
export const GPU_ERRNO = Object.freeze({
  resource: -ENOMEM,
  terminal: -EPIPE,
  /** Malformed or over-limit open request. */
  invalid: -EINVAL,
});

/** Bytes before a record ring's data; the page owner sizes ring backings from it. */
export const RECORD_RING_HEADER_BYTES = 64;
/** Int32 cell indexes of a record ring header that the page owner must also write. */
export const RING_PUBLICATION_WORD = 0;
export const RING_WAKE_CELL = 4;
