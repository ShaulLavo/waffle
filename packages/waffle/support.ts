/** @public Results of the live browser capability checks. */
export interface RuntimeSupport {
  readonly worker: boolean;
  /** Shared memory was written in a module worker and read back by the page. */
  readonly sharedArrayBuffer: boolean;
  readonly webgpu: boolean;
  /** Omitted unless the JSPI smoke test was requested. */
  readonly jspi?: boolean;
}

/** @public Selects the optional live JSPI check. */
export interface RuntimeSupportOptions {
  readonly jspi?: boolean;
}

/** The probe worker adds one to the shared cell; the JSPI probe module does the same to its result. */
const PROBE_SEED = 41;
const PROBE_ANSWER = PROBE_SEED + 1;
const PROBE_CELL = 0;

const noWorker = { worker: false, sharedArrayBuffer: false };

async function probeWorker(): Promise<Pick<RuntimeSupport, "worker" | "sharedArrayBuffer">> {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./browser/worker/support.ts", import.meta.url), {
      type: "module",
      name: "waffle-support",
    });
  } catch {
    return noWorker;
  }
  const reply = Promise.withResolvers<boolean>();
  const timeout = setTimeout(() => reply.resolve(false), 5000);
  worker.onmessage = ({ data }) => reply.resolve(data === true);
  worker.onerror = (event) => {
    event.preventDefault();
    reply.resolve(false);
  };
  worker.onmessageerror = () => reply.resolve(false);
  try {
    const cells = postWorkerProbe(worker);
    const alive = await reply.promise;
    return {
      worker: alive,
      sharedArrayBuffer: alive && !!cells && Atomics.load(cells, PROBE_CELL) === PROBE_ANSWER,
    };
  } catch {
    return noWorker;
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}

function postWorkerProbe(worker: Worker): Int32Array | undefined {
  try {
    const cells = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(cells, PROBE_CELL, PROBE_SEED);
    worker.postMessage(cells);
    return cells;
  } catch {
    worker.postMessage(null);
    return undefined;
  }
}

interface GpuProbe {
  requestAdapter(): Promise<{ requestDevice(): Promise<{ destroy(): void }> } | null>;
}

async function probeWebGpu(): Promise<boolean> {
  try {
    const navigator = globalThis.navigator;
    const gpu: GpuProbe | undefined = navigator && Reflect.get(navigator, "gpu");
    const adapter = await gpu?.requestAdapter();
    if (!adapter) return false;
    const device = await adapter.requestDevice();
    device.destroy();
    return true;
  } catch {
    return false;
  }
}

interface Jspi {
  readonly Suspending: new (callback: () => Promise<number>) => WebAssembly.ImportValue;
  promising(exported: CallableFunction): () => Promise<number>;
}

function hasJspi(wasm: typeof WebAssembly): wasm is typeof WebAssembly & Jspi {
  return (
    "Suspending" in wasm &&
    typeof wasm.Suspending === "function" &&
    "promising" in wasm &&
    typeof wasm.promising === "function"
  );
}

async function probeJspi(): Promise<boolean> {
  const wasm = globalThis.WebAssembly;
  if (!wasm || !hasJspi(wasm)) return false;
  try {
    const module = new wasm.Module(
      Uint8Array.from(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(
          [1, 5, 1, 96, 0, 1, 127], // () -> i32
          [2, 10, 1, 1, 112, 4, 119, 97, 105, 116, 0, 0], // import p.wait
          [3, 2, 1, 0],
          [7, 7, 1, 3, 114, 117, 110, 0, 1], // export run
          [10, 9, 1, 7, 0, 16, 0, 65, 1, 106, 11], // call wait; return value + 1
        ),
      ),
    );
    const gate = Promise.withResolvers<number>();
    let entered = false;
    const wait = new wasm.Suspending(() => {
      entered = true;
      return gate.promise;
    });
    const { run } = new wasm.Instance(module, { p: { wait } }).exports;
    if (typeof run !== "function") return false;
    const suspended = wasm.promising(run)();
    const enteredBeforeRelease = entered;
    gate.resolve(PROBE_SEED);
    return (await suspended) === PROBE_ANSWER && enteredBeforeRelease;
  } catch {
    return false;
  }
}

/** Tests host facilities without creating a runtime or opening a workspace. */
/** @public Checks browser capabilities before a runtime starts. */
export async function probeRuntimeSupport(
  options: RuntimeSupportOptions = {},
): Promise<RuntimeSupport> {
  const [worker, webgpu, jspi] = await Promise.all([
    probeWorker(),
    probeWebGpu(),
    options.jspi ? probeJspi() : undefined,
  ]);
  return { ...worker, webgpu, ...(jspi === undefined ? {} : { jspi }) };
}
