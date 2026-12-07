export interface OpenTerminalOptions {
  readonly cols?: number;
  readonly rows?: number;
}

export interface RuntimeTerminal {
  /** Write host input bytes into the PTY master. Returns bytes accepted (0 when ingress is full). */
  write(bytes: Uint8Array): number;
  /** Resolves once the PTY master ingress has room for more bytes; rejects if closed. */
  writable(): Promise<void>;
  /** Pull-based stream of PTY master output bytes; backpressures slave writers when unread. */
  readonly output: ReadableStream<Uint8Array>;
  /** Update terminal geometry and deliver `SIGWINCH` to the foreground process group. */
  resize(cols: number, rows: number): void;
  /** Close the host master (sends `SIGHUP`/`SIGCONT` to the controlling session and ends `output`). */
  close(): void;
}

export interface RuntimeTerminalBackend {
  write(bytes: Uint8Array): number;
  writable(): Promise<void>;
  pullOutput(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void>;
  cancelOutput(): void;
  resize(cols: number, rows: number): void;
  close(): void;
  acquireLease(): Promise<unknown>;
}

export interface RuntimeTerminalHandle {
  readonly runtime: object;
  isClosed(): boolean;
  acquireLease(): Promise<unknown>;
}

const PRE_OPEN_INGRESS_CAP = 65_536;
const handles = new WeakMap<object, RuntimeTerminalHandle>();

export function validateTerminalDimension(value: unknown, name: "cols" | "rows"): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 0xffff) {
    throw new RangeError(`Terminal ${name} must be an integer between 1 and 65535`);
  }
  return value;
}

export function lookupRuntimeTerminal(value: unknown): RuntimeTerminalHandle | undefined {
  return typeof value === "object" && value !== null ? handles.get(value) : undefined;
}

export function isRuntimeTerminal(value: unknown): value is RuntimeTerminal {
  return lookupRuntimeTerminal(value) !== undefined;
}

export interface RuntimeTerminalShellInit {
  readonly runtime: { readonly disposed: boolean };
  readonly disposeSignal?: AbortSignal;
  readonly cols: number;
  readonly rows: number;
  readonly loadBackend: (
    cols: number,
    rows: number,
    isClosed: () => boolean,
  ) => Promise<RuntimeTerminalBackend>;
}

/**
 * Synchronous host terminal shell so `runtime.openTerminal()` returns immediately without
 * eagerly pulling process/broker modules into the initial browser bundle.
 */
export function createRuntimeTerminalShell(init: RuntimeTerminalShellInit): RuntimeTerminal {
  let cols = init.cols;
  let rows = init.rows;
  let closed = false;
  let outputCancelled = false;
  let backend: RuntimeTerminalBackend | undefined;
  let preOpenBytes = 0;
  const preOpenChunks: Uint8Array[] = [];
  const closeWaiters = new Set<() => void>();
  const cancelWaiters = new Set<() => void>();

  const drainWaiters = (waiters: Set<() => void>): void => {
    if (waiters.size === 0) return;
    const list = Array.from(waiters);
    waiters.clear();
    for (const wake of list) wake();
  };

  const onDispose = (): void => {
    drainWaiters(closeWaiters);
  };
  if (!init.disposeSignal?.aborted) {
    init.disposeSignal?.addEventListener("abort", onDispose, { once: true });
  }

  const waitBackend = async (alsoCancel: boolean): Promise<RuntimeTerminalBackend | undefined> => {
    if (backend) return backend;
    if (closed || init.runtime.disposed || (alsoCancel && outputCancelled)) return undefined;
    let wake!: () => void;
    const interrupt = new Promise<undefined>((resolve) => {
      wake = () => resolve(undefined);
    });
    closeWaiters.add(wake);
    if (alsoCancel) cancelWaiters.add(wake);
    try {
      return await Promise.race([backendPromise, interrupt]);
    } finally {
      closeWaiters.delete(wake);
      if (alsoCancel) cancelWaiters.delete(wake);
    }
  };

  const drainPreOpen = (): readonly Uint8Array[] => {
    const drained = preOpenChunks.splice(0, preOpenChunks.length);
    preOpenBytes = 0;
    return drained;
  };

  const backendPromise = Promise.resolve().then(() => {
    const startedCols = cols;
    const startedRows = rows;
    return init
      .loadBackend(startedCols, startedRows, () => closed)
      .then((loaded) => {
        backend = loaded;
        if (closed || init.runtime.disposed) {
          drainPreOpen();
          loaded.close();
          return loaded;
        }
        for (const chunk of drainPreOpen()) {
          if (chunk.byteLength > 0) loaded.write(chunk);
        }
        if (cols !== startedCols || rows !== startedRows) loaded.resize(cols, rows);
        if (outputCancelled) loaded.cancelOutput();
        return loaded;
      });
  });
  void backendPromise.catch(() => {});

  const assertOpen = (): void => {
    if (init.runtime.disposed) throw new Error("Runtime is disposed");
    if (closed) throw new Error("Terminal is closed");
  };

  const output = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (outputCancelled) return;
        if (closed || init.runtime.disposed) {
          controller.close();
          return;
        }
        let loaded = backend;
        if (!loaded) {
          try {
            loaded = await waitBackend(true);
          } catch (error) {
            if (outputCancelled) return;
            if (closed || init.runtime.disposed) {
              controller.close();
              return;
            }
            throw error;
          }
          if (outputCancelled) return;
          if (!loaded || closed || init.runtime.disposed) {
            controller.close();
            return;
          }
        }
        await loaded.pullOutput(controller);
      },
      cancel() {
        outputCancelled = true;
        drainWaiters(cancelWaiters);
        backend?.cancelOutput();
      },
    },
    { highWaterMark: 0 },
  );

  const terminal: RuntimeTerminal = {
    write(bytes: Uint8Array): number {
      if (!(bytes instanceof Uint8Array))
        throw new TypeError("Terminal write expects a Uint8Array");
      assertOpen();
      if (bytes.byteLength === 0) return 0;
      if (backend) return backend.write(bytes);
      const room = PRE_OPEN_INGRESS_CAP - preOpenBytes;
      if (room <= 0) return 0;
      const take = Math.min(bytes.byteLength, room);
      preOpenChunks.push(bytes.slice(0, take));
      preOpenBytes += take;
      return take;
    },
    async writable(): Promise<void> {
      assertOpen();
      if (backend) return backend.writable();
      if (preOpenBytes < PRE_OPEN_INGRESS_CAP) return;
      const loaded = await waitBackend(false);
      assertOpen();
      return loaded!.writable();
    },
    output,
    resize(nextCols: number, nextRows: number): void {
      const checkedCols = validateTerminalDimension(nextCols, "cols");
      const checkedRows = validateTerminalDimension(nextRows, "rows");
      if (closed || init.runtime.disposed) return;
      cols = checkedCols;
      rows = checkedRows;
      backend?.resize(cols, rows);
    },
    close(): void {
      if (closed) return;
      closed = true;
      preOpenChunks.length = 0;
      preOpenBytes = 0;
      init.disposeSignal?.removeEventListener("abort", onDispose);
      drainWaiters(closeWaiters);
      drainWaiters(cancelWaiters);
      backend?.close();
    },
  };

  handles.set(terminal, {
    runtime: init.runtime,
    isClosed: () => closed || init.runtime.disposed,
    async acquireLease() {
      assertOpen();
      const loaded = await waitBackend(false);
      assertOpen();
      return loaded!.acquireLease();
    },
  });

  return Object.freeze(terminal);
}
