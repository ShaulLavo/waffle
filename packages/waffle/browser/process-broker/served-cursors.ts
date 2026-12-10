import { CURSOR_CELL_BYTES } from "../../core/virtual-cursor.js";

interface PostedCursor {
  readonly rootPid: number;
  readonly cell: SharedArrayBuffer;
}

/** A kernel request for a cell not posted yet, bound to its installer's root when known. */
interface WaitingRequest {
  readonly rootPid: number | undefined;
  readonly resolve: (cell: SharedArrayBuffer | undefined) => void;
}

export interface ServedCursorsHost {
  /** The root of the live process with fs context `context`; `undefined` once it is gone. */
  rootOf(context: number): number | undefined;
  /**
   * Every live image of root `rootPid` (of every root, when `undefined`) has had each notice it
   * counted dispatched. An image whose join released before then lost the rest with it.
   */
  noticesArrived(rootPid: number | undefined): boolean;
}

/**
 * The synthetic-file offset cells guests posted on their images' attachment ports, served to the
 * fs kernel by id. A lane posts a cell before it installs the file's kernel slot, on another
 * channel, so a kernel request can arrive first and waits for the post.
 *
 * Each wait ends. The installing lane counts its post before it installs, and the kernel asks only
 * after the install, so by the time a request arrives its post is counted on its image's join.
 * While some image of the installer's root still has counted notices in flight, the post may be
 * among them and the request waits. Once none does, an id still unknown can no longer arrive: the
 * image that counted it stopped, and its join released, before the post was delivered. The
 * request is then answered `undefined`, and the kernel fails the operation `EIO`. A request also
 * ends with the description's release: the kernel asks only while the description is open, so the
 * release follows. When the installer's process is gone, every root's images are checked.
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
  readonly #waiting = new Map<string, WaitingRequest[]>();

  constructor(private readonly host: ServedCursorsHost) {}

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

  /**
   * Cursor `cursorId`'s cell, which a lane of fs context `installer` posted. `undefined` when the
   * description goes first, when the post can no longer arrive, or when another root posted it.
   */
  cursor(cursorId: string, installer: number): Promise<SharedArrayBuffer | undefined> {
    const rootPid = this.host.rootOf(installer);
    const posted = this.#posted.get(cursorId);
    if (posted) {
      const foreign = rootPid !== undefined && posted.rootPid !== rootPid;
      return Promise.resolve(foreign ? undefined : posted.cell);
    }
    if (this.host.noticesArrived(rootPid)) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const request = { rootPid, resolve };
      const waiting = this.#waiting.get(cursorId);
      if (waiting) waiting.push(request);
      else this.#waiting.set(cursorId, [request]);
    });
  }

  /**
   * An image of root `rootPid` had a notice dispatched or its join released: a request of that
   * root, or of an unknown one, whose post can no longer arrive is answered `undefined`.
   */
  noticed(rootPid: number): void {
    for (const [cursorId, requests] of this.#waiting) {
      const kept = requests.filter((request) => !this.#lost(request, rootPid));
      if (kept.length === requests.length) continue;
      if (kept.length) this.#waiting.set(cursorId, kept);
      else this.#waiting.delete(cursorId);
    }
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
   * Root `rootPid` retired: the cells its processes posted go. No image of the root is left, so a
   * request for one after this is answered `undefined`.
   */
  rootRetired(rootPid: number): void {
    for (const [cursorId, posted] of this.#posted) {
      if (posted.rootPid === rootPid) this.#posted.delete(cursorId);
    }
    this.#releasedEarly.clear();
  }

  /** Answers `request` with `undefined` when its post can no longer arrive. */
  #lost(request: WaitingRequest, rootPid: number): boolean {
    if (request.rootPid !== undefined && request.rootPid !== rootPid) return false;
    if (!this.host.noticesArrived(request.rootPid)) return false;
    request.resolve(undefined);
    return true;
  }

  #settle(cursorId: string, cell: SharedArrayBuffer | undefined): void {
    const waiting = this.#waiting.get(cursorId);
    if (!waiting) return;
    this.#waiting.delete(cursorId);
    for (const request of waiting) request.resolve(cell);
  }
}
