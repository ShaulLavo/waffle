import { CURSOR_CELL_BYTES } from "../../core/virtual-cursor.js";

interface PostedCursor {
  readonly rootPid: number;
  readonly cell: SharedArrayBuffer;
}

/**
 * The synthetic-file offset cells guests posted on their images' attachment ports, served to the
 * fs kernel by id. A lane posts a cell before it installs the file's kernel slot, on another
 * channel, so a kernel request can arrive first and waits for the post. Each wait ends: with the
 * post, which an image's stop waits for because the image counts it, or with the description's
 * release. The kernel asks only while the description is open, so the release always follows,
 * and comes once the description's last holder closes it or exits.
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
  readonly #waiting = new Map<string, ((cell: SharedArrayBuffer | undefined) => void)[]>();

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
    this.#settle(cursorId, cell);
  }

  /** Cursor `cursorId`'s cell, once posted; `undefined` if its description goes first. */
  cursor(cursorId: string): Promise<SharedArrayBuffer | undefined> {
    const posted = this.#posted.get(cursorId);
    if (posted) return Promise.resolve(posted.cell);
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
    if (!this.#posted.delete(cursorId)) this.#releasedEarly.add(cursorId);
    this.#settle(cursorId, undefined);
  }

  /** The kernel refused the slot `cursorId` was posted for; the post came first on the same port. */
  withdrawn(cursorId: unknown): void {
    if (typeof cursorId === "string") this.#posted.delete(cursorId);
  }

  /**
   * Root `rootPid` retired: the cells its processes posted go. A request for one after this waits
   * for the description's release, which the root's exit brings.
   */
  rootRetired(rootPid: number): void {
    for (const [cursorId, posted] of this.#posted) {
      if (posted.rootPid === rootPid) this.#posted.delete(cursorId);
    }
    this.#releasedEarly.clear();
  }

  #settle(cursorId: string, cell: SharedArrayBuffer | undefined): void {
    const waiting = this.#waiting.get(cursorId);
    if (!waiting) return;
    this.#waiting.delete(cursorId);
    for (const resolve of waiting) resolve(cell);
  }
}
