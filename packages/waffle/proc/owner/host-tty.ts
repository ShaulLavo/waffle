import { spawnError } from "../start-failure.js";
import { HOST_TTY_CALLER } from "../tty/caller.js";
import type { TtyParkContext } from "../tty/controller.js";
import { ProcessErrno } from "../types.js";
import { OwnerControlType, OwnerPageType } from "./message-types.js";
import type { OwnerControlMessage, OwnerPage } from "./service.js";
import type { OwnerRoot } from "./spawn.js";

const WASI_EIO = 29;
const EMPTY_TTY_REPLY = new Uint8Array(0);

/** Owns host-held PTY master open/read/write/resize/cancel forwarding on `ProcessOwnerService`. */
export class OwnerHostTtyBridge {
  private readonly reads = new Map<
    number,
    { readonly root: number; readonly cancel: () => void }
  >();

  constructor(
    private readonly getRoot: (key: number) => OwnerRoot | undefined,
    private readonly page: OwnerPage,
  ) {}

  cancelRoot(root: number): void {
    for (const [id, entry] of Array.from(this.reads)) {
      if (entry.root !== root) continue;
      this.reads.delete(id);
      entry.cancel();
    }
  }

  clear(): void {
    this.reads.clear();
  }

  private postReadResult(id: number, result: number, payload?: Uint8Array): void {
    if (result < 0) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_READ_REPLY,
        id,
        ok: false,
        errno: -result,
      });
      return;
    }
    this.page.postMessage({
      type: OwnerPageType.HOST_TTY_READ_REPLY,
      id,
      ok: true,
      bytes: payload ?? EMPTY_TTY_REPLY,
      eof: result === 0,
    });
  }

  private createReadPark(id: number, root: number): TtyParkContext {
    let settled = false;
    let cancelled = false;
    const cancel = (): void => {
      if (settled) return;
      cancelled = true;
      settled = true;
      this.postReadResult(id, 0);
    };
    return {
      onPark: () => {
        this.reads.set(id, { root, cancel });
      },
      tryClaim: () => !settled && !cancelled,
      isCancelled: () => cancelled,
      complete: (result, payload) => {
        if (settled) return;
        settled = true;
        this.reads.delete(id);
        this.postReadResult(id, result, payload);
      },
    };
  }

  open(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_OPEN }>,
  ): void {
    const root = this.getRoot(message.root);
    if (!root) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_OPENED,
        id: message.id,
        ok: false,
        errno: ProcessErrno.SRCH,
      });
      return;
    }
    try {
      const opened = root.ttys.openHostMaster(message.cols, message.rows);
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_OPENED,
        id: message.id,
        ok: true,
        slot: opened.slot,
        generation: opened.generation,
        endpointId: opened.endpointId,
      });
    } catch (error) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_OPENED,
        id: message.id,
        ok: false,
        errno: spawnError(error).errno,
      });
    }
  }

  write(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_WRITE }>,
  ): void {
    const root = this.getRoot(message.root);
    if (!root) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_WRITTEN,
        id: message.id,
        ok: false,
        consumed: 0,
        errno: ProcessErrno.SRCH,
      });
      return;
    }
    try {
      const op = root.ttys.write(HOST_TTY_CALLER, message.endpointId, message.bytes, true);
      const ok = op.kind === "done" && op.result >= 0;
      const consumed = ok ? op.result : 0;
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_WRITTEN,
        id: message.id,
        ok,
        consumed,
        ...(ok ? {} : { errno: op.kind === "done" ? -op.result : WASI_EIO }),
      });
    } catch (error) {
      this.page.postMessage({
        type: OwnerPageType.HOST_TTY_WRITTEN,
        id: message.id,
        ok: false,
        consumed: 0,
        errno: spawnError(error).errno,
      });
    }
  }

  read(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_READ }>,
  ): void {
    const root = this.getRoot(message.root);
    if (!root) {
      this.postReadResult(message.id, 0);
      return;
    }
    const park = this.createReadPark(message.id, message.root);
    try {
      const op = root.ttys.read(
        HOST_TTY_CALLER,
        message.endpointId,
        message.maxBytes,
        false,
        park,
        true,
      );
      if (op.kind === "done") this.postReadResult(message.id, op.result, op.payload);
    } catch (error) {
      this.reads.delete(message.id);
      this.postReadResult(message.id, -spawnError(error).errno);
    }
  }

  cancelRead(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_READ_CANCEL }>,
  ): void {
    const pending = this.reads.get(message.id);
    if (!pending) return;
    this.reads.delete(message.id);
    pending.cancel();
    this.getRoot(message.root)?.ttys.pruneCancelledWaiters();
  }

  resize(
    message: Extract<OwnerControlMessage, { type: typeof OwnerControlType.HOST_TTY_RESIZE }>,
  ): void {
    const root = this.getRoot(message.root);
    if (!root) return;
    try {
      root.ttys.resizeHostMaster(message.endpointId, message.cols, message.rows);
    } catch {
      /* Ignore resize after host master close. */
    }
  }
}
