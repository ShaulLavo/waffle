/** Bytes of a synthetic file's offset cell: one 64-bit offset. */
const CURSOR_CELL_BYTES = 8;

interface PostedCursor {
  readonly rootPid: number;
  readonly cell: SharedArrayBuffer;
}

/**
 * The synthetic-file offset cells guests posted on their images' attachment ports, served to the
 * fs kernel by id. A lane posts a cell before it installs the file's kernel slot, but on another
 * channel, so a kernel request can arrive first and waits for the post. The kernel says when the
 * description that installed a cursor is gone, and a root's retirement drops what its processes
 * posted: a cell posted after its description was gone waits for that.
 */
export class ServedCursors {
  readonly #posted = new Map<string, PostedCursor>();
  readonly #waiting = new Map<string, ((cell: SharedArrayBuffer | undefined) => void)[]>();

  /** Cells the page holds now. */
  get size(): number {
    return this.#posted.size;
  }

  /** A guest of root `rootPid` posted `cell` as cursor `cursorId`. The first post of an id wins. */
  post(rootPid: number, cursorId: unknown, cell: unknown): void {
    if (typeof cursorId !== "string" || this.#posted.has(cursorId)) return;
    if (!(cell instanceof SharedArrayBuffer) || cell.byteLength !== CURSOR_CELL_BYTES) return;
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

  /** The description that installed cursor `cursorId` is gone. */
  released(cursorId: string): void {
    this.#posted.delete(cursorId);
    this.#settle(cursorId, undefined);
  }

  /** Root `rootPid` retired: nothing of its processes will relay a cursor again. */
  rootRetired(rootPid: number): void {
    for (const [cursorId, posted] of this.#posted) {
      if (posted.rootPid === rootPid) this.#posted.delete(cursorId);
    }
  }

  #settle(cursorId: string, cell: SharedArrayBuffer | undefined): void {
    const waiting = this.#waiting.get(cursorId);
    if (!waiting) return;
    this.#waiting.delete(cursorId);
    for (const resolve of waiting) resolve(cell);
  }
}
