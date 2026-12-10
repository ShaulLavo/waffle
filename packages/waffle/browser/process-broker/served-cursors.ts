import { CURSOR_CELL_BYTES } from "../../core/virtual-cursor.js";

interface PostedCursor {
  readonly rootPid: number;
  readonly cell: SharedArrayBuffer;
}

/** Why the page will never serve a cursor id it has not got. */
const Unserved = Object.freeze({
  /** The kernel released the description before the post arrived: the post is dropped on arrival. */
  RELEASED: "released",
  /** The cell went with its root's retirement: a later request fails at once. */
  RETIRED: "retired",
} as const);
type UnservedReason = (typeof Unserved)[keyof typeof Unserved];

/**
 * The synthetic-file offset cells guests posted on their images' attachment ports, served to the
 * fs kernel by id. A lane posts a cell before it installs the file's kernel slot, on another
 * channel, so a kernel request can arrive first and waits for the post. Each wait ends: with the
 * post, which an image's stop waits for because the image counts it; with the description's
 * release, which the kernel sends after every request for it; or, for a cell that went with its
 * root, at once.
 *
 * Each id the page holds goes with the kernel's release, the guest's withdrawal of a refused
 * install, or the arrival of a post the kernel released first. A cell its root retired with is
 * remembered by id until the kernel's release; one whose lane was killed between its post and its
 * install is never released, and stays remembered as an id.
 */
export class ServedCursors {
  readonly #posted = new Map<string, PostedCursor>();
  readonly #unserved = new Map<string, UnservedReason>();
  readonly #waiting = new Map<string, ((cell: SharedArrayBuffer | undefined) => void)[]>();

  /** Cells the page holds now. */
  get size(): number {
    return this.#posted.size;
  }

  /** Ids the page will not serve and still remembers. */
  get unserved(): number {
    return this.#unserved.size;
  }

  /** A guest of root `rootPid` posted `cell` as cursor `cursorId`. The first post of an id wins. */
  post(rootPid: number, cursorId: unknown, cell: unknown): void {
    if (typeof cursorId !== "string" || this.#posted.has(cursorId)) return;
    if (!(cell instanceof SharedArrayBuffer) || cell.byteLength !== CURSOR_CELL_BYTES) return;
    const unserved = this.#unserved.get(cursorId);
    if (unserved === Unserved.RELEASED) this.#unserved.delete(cursorId);
    if (unserved !== undefined) return;
    this.#posted.set(cursorId, { rootPid, cell });
    this.#settle(cursorId, cell);
  }

  /** Cursor `cursorId`'s cell, once posted; `undefined` if the page will never serve it. */
  cursor(cursorId: string): Promise<SharedArrayBuffer | undefined> {
    const posted = this.#posted.get(cursorId);
    if (posted) return Promise.resolve(posted.cell);
    if (this.#unserved.has(cursorId)) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiting = this.#waiting.get(cursorId);
      if (waiting) waiting.push(resolve);
      else this.#waiting.set(cursorId, [resolve]);
    });
  }

  /**
   * The description that installed cursor `cursorId` is gone. The kernel asks for no cursor after
   * this, so a request still waiting has its answer, and the id is remembered only for a post
   * still on its way.
   */
  released(cursorId: string): void {
    const held = this.#posted.delete(cursorId) || this.#unserved.delete(cursorId);
    if (!held) this.#unserved.set(cursorId, Unserved.RELEASED);
    this.#settle(cursorId, undefined);
  }

  /** The kernel refused the slot `cursorId` was posted for; the post came first on the same port. */
  withdrawn(cursorId: unknown): void {
    if (typeof cursorId === "string") this.#posted.delete(cursorId);
  }

  /** Root `rootPid` retired: the cells its processes posted go, and a request for one fails. */
  rootRetired(rootPid: number): void {
    for (const [cursorId, posted] of this.#posted) {
      if (posted.rootPid !== rootPid) continue;
      this.#posted.delete(cursorId);
      this.#unserved.set(cursorId, Unserved.RETIRED);
    }
  }

  #settle(cursorId: string, cell: SharedArrayBuffer | undefined): void {
    const waiting = this.#waiting.get(cursorId);
    if (!waiting) return;
    this.#waiting.delete(cursorId);
    for (const resolve of waiting) resolve(cell);
  }
}
