import { CursorCell } from "../../core/virtual-cursor.js";
import { BigInt64ArrayConstructor } from "../../proc/intrinsics/core.ts";
import { Errno, VfsErrnoError } from "../errno.js";
import { EndpointIoOp } from "../transport/lane-layout.js";
import type { RelayReply } from "./pipe-ring-relay.js";

/** Bytes of a synthetic file's shared cursor cell: one 64-bit offset. */
const CURSOR_CELL_BYTES = 8;

/** Where the kernel maps the cursors of synthetic files it relays: the page they were posted to. */
export interface CursorSource {
  /** Cursor `cursorId`'s cell, or `undefined` once nothing serves it. */
  map(cursorId: string): Promise<SharedArrayBuffer | undefined>;
}

/** A synthetic file's description whose offset a relayed operation moves. */
export interface CursorRelayTarget {
  readonly cursor: string;
  /** The file's length: its text is the same in every realm. */
  readonly length: number;
  /** The description (`CanonicalOfd.id`), the one user of the cursor's mapping. */
  readonly descriptionId: bigint;
}

/**
 * The kernel's side of a synthetic file's relayed offset: it maps the cell its opener shared, on a
 * relayed lane's first operation, and runs that lane's reads, seeks and tells on it as a lane that
 * maps the cell would. A description's mapping goes when the description does.
 */
export class CursorRelay {
  private readonly cells = new Map<bigint, Promise<CursorCell | undefined>>();

  constructor(private readonly source: CursorSource) {}

  /** Cursors the relay maps now. */
  get mapped(): number {
    return this.cells.size;
  }

  /** One operation on `target`'s offset. */
  async serve(target: CursorRelayTarget, op: number, request: Uint8Array, arg: bigint) {
    const cell = await this.use(target);
    if (!cell) throw new VfsErrnoError(Errno.ENOTSUP, "The cursor is not served to the kernel");
    return operate(cell, target.length, op, request, arg);
  }

  /** Description `descriptionId` is gone: the kernel no longer maps its cursor. */
  ended(descriptionId: bigint): void {
    this.cells.delete(descriptionId);
  }

  private use(target: CursorRelayTarget): Promise<CursorCell | undefined> {
    let cell = this.cells.get(target.descriptionId);
    if (!cell) {
      cell = this.source.map(target.cursor).then(mappedCell);
      this.cells.set(target.descriptionId, cell);
    }
    return cell;
  }
}

function mappedCell(buffer: SharedArrayBuffer | undefined): CursorCell | undefined {
  if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== CURSOR_CELL_BYTES) {
    return undefined;
  }
  return new CursorCell(new BigInt64ArrayConstructor(buffer));
}

function offsetReply(offset: bigint | number): RelayReply {
  if (typeof offset === "number") throw new VfsErrnoError(Errno.EINVAL, "Invalid seek");
  return { res: offset, replyBytes: 0 };
}

function operate(
  cell: CursorCell,
  length: number,
  op: number,
  request: Uint8Array,
  arg: bigint,
): RelayReply {
  if (op === EndpointIoOp.READ) {
    const requested = arg > BigInt(length) ? length : Number(arg);
    return { res: BigInt(cell.claim(length, requested)), replyBytes: 0 };
  }
  if (op === EndpointIoOp.TELL) return offsetReply(cell.tell());
  if (op !== EndpointIoOp.SEEK || request.byteLength < 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Unknown cursor op ${op}`);
  }
  return offsetReply(cell.seek(BigInt.asIntN(64, arg), request[0]!, length));
}
