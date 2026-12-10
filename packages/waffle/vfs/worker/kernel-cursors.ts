import type { CursorRelay } from "./cursor-relay.js";
import type { PageRequests } from "./page-request.js";
import { CursorEventType, type KernelEventSink } from "./protocol.js";

/**
 * The fs kernel's synthetic-file cursors. A lane that opens a synthetic file posts its offset cell
 * to the page under an id and installs the file's slot with that id; the relay that runs another
 * realm's reads and seeks on the cell loads on its first use and maps the cell from the page. The
 * page keeps a posted cell until the kernel says its description is gone.
 */
export class KernelCursors {
  private relay: Promise<CursorRelay> | undefined;
  private loaded: CursorRelay | undefined;

  constructor(
    private readonly emit: () => KernelEventSink | undefined,
    private readonly page: PageRequests,
  ) {}

  /** The relay, loaded on first use. */
  server(): Promise<CursorRelay> {
    this.relay ??= import("./cursor-relay.js").then(({ CursorRelay }) => {
      this.loaded = new CursorRelay({
        map: (cursorId, installer) => this.request(cursorId, installer),
      });
      return this.loaded;
    });
    return this.relay;
  }

  /**
   * The description that installed cursor `cursorId` is gone. A relay still loading needs no
   * word of it: an operation checks that its description is open before it maps the cursor.
   */
  ended(descriptionId: bigint, cursorId: string): void {
    this.loaded?.ended(descriptionId);
    this.emit()?.({ type: CursorEventType.RELEASED, cursor: cursorId });
  }

  private request(cursorId: string, installer: number): Promise<SharedArrayBuffer | undefined> {
    return this.page.ask<SharedArrayBuffer>((request) => ({
      type: CursorEventType.REQUEST,
      cursor: cursorId,
      installer,
      request,
    }));
  }
}
