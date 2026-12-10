import { CURSOR_CELL_BYTES } from "../../core/virtual-cursor.js";
import { NoticeWaits, type NoticeWaitsHost } from "./notice-waits.js";

interface PostedCursor {
  readonly rootPid: number;
  readonly cell: SharedArrayBuffer;
}

export interface ServedCursorsHost extends NoticeWaitsHost {
  /** The root of the live process with fs context `context`; `undefined` once it is gone. */
  rootOf(context: number): number | undefined;
}

/**
 * The synthetic-file offset cells guests posted on their images' attachment ports, served to the
 * fs kernel by id. A lane posts a cell before it installs the file's kernel slot, on another
 * channel, so a kernel request can arrive first and waits for the post (`NoticeWaits`). A post
 * that can no longer arrive is answered `undefined`, and the kernel fails the operation `EIO`. A
 * request also ends with the description's release: the kernel asks only while the description is
 * open, so the release follows.
 *
 * What the page holds goes with the kernel's release, the guest's withdrawal of a refused install,
 * or the poster's root: a root's retirement drops every cell its processes posted, including one
 * whose lane was killed between its post and its install, which the kernel never knew. An id the
 * kernel released before its post arrived is remembered so the post is dropped on arrival, until
 * the next root retires. Its root is unknown until the post arrives; a post that comes after that
 * is kept as any post is, and goes with its own root.
 */
export class ServedCursors {
  readonly #posted = new Map<string, PostedCursor>();
  /** Ids the kernel released before their posts arrived. */
  readonly #releasedEarly = new Set<string>();
  readonly #notices: NoticeWaits;

  constructor(private readonly host: ServedCursorsHost) {
    this.#notices = new NoticeWaits(host);
  }

  /** Cells the page holds now. */
  get size(): number {
    return this.#posted.size;
  }

  /** Ids released before their posts arrived that the page still remembers. */
  get releasedEarly(): number {
    return this.#releasedEarly.size;
  }

  /** A guest of root `rootPid` posted `cell` as cursor `cursorId`. The first post of an id wins. */
  post(rootPid: number, cursorId: unknown, cell: unknown): void {
    if (typeof cursorId !== "string" || this.#posted.has(cursorId)) return;
    if (!(cell instanceof SharedArrayBuffer) || cell.byteLength !== CURSOR_CELL_BYTES) return;
    if (this.#releasedEarly.delete(cursorId)) return;
    this.#posted.set(cursorId, { rootPid, cell });
    this.#notices.arrived(cursorId);
  }

  /**
   * Cursor `cursorId`'s cell, which a lane of fs context `installer` posted. `undefined` when the
   * description goes first, when the post can no longer arrive, or when another root posted it.
   */
  async cursor(cursorId: string, installer: number): Promise<SharedArrayBuffer | undefined> {
    const rootPid = this.host.rootOf(installer);
    if (!this.#posted.has(cursorId)) await this.#notices.until(cursorId, rootPid);
    const posted = this.#posted.get(cursorId);
    const foreign = rootPid !== undefined && posted?.rootPid !== rootPid;
    return foreign ? undefined : posted?.cell;
  }

  /**
   * An image of root `rootPid` had a notice dispatched or its join released: a request of that
   * root, or of an unknown one, whose post can no longer arrive is answered `undefined`.
   */
  noticed(rootPid: number): void {
    this.#notices.noticed(rootPid);
  }

  /**
   * The description that installed cursor `cursorId` is gone. The kernel asks for no cursor after
   * this, so a request still waiting has its answer, and the id is remembered only for a post
   * still on its way.
   */
  released(cursorId: string): void {
    if (!this.#posted.delete(cursorId)) this.#releasedEarly.add(cursorId);
    this.#notices.arrived(cursorId);
  }

  /** The kernel refused the slot `cursorId` was posted for; the post came first on the same port. */
  withdrawn(cursorId: unknown): void {
    if (typeof cursorId === "string") this.#posted.delete(cursorId);
  }

  /**
   * Root `rootPid` retired: the cells its processes posted go. No image of the root is left, so a
   * request for one after this is answered `undefined`.
   */
  rootRetired(rootPid: number): void {
    for (const [cursorId, posted] of this.#posted) {
      if (posted.rootPid === rootPid) this.#posted.delete(cursorId);
    }
    this.#releasedEarly.clear();
  }
}
