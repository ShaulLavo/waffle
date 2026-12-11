import {
  createPythonPayload,
  PYTHON_ARGV0,
  type PythonPayloadOptions,
  type PythonPayloadRuntime,
} from "./python-payload.ts";
import {
  defineProgramPackage,
  type PreparedReceipt,
  type ProgramCatalog,
} from "@waffle-os/runtime/programs";
import { prepared as packagedPrepared } from "#prepared/python";

export const PYTHON_PATH = "/usr/bin/python";
export { PYTHON_ARGV0 };
/** The packaged interpreter's receipt, for a caller that serves `assets/python.wasm` from its own
 * `wasmUrl`. */
export const PYTHON_PREPARED: PreparedReceipt = packagedPrepared;
export * from "./python-payload.ts";

export type PythonSource = Uint8Array | (() => Uint8Array | Promise<Uint8Array>);
export type PythonOptions = PythonPayloadOptions & {
  /** The receipt of prepared interpreter bytes. The packaged interpreter's receipt applies by
   * default, and only when neither `wasmUrl` nor `source` replaces it. */
  readonly prepared?: PreparedReceipt;
} & (
    | { readonly wasmUrl?: string | URL; readonly source?: never }
    | { readonly source: PythonSource; readonly wasmUrl?: never }
  );

export type PythonRuntime = PythonPayloadRuntime;

/**
 * The family-owned part of a Waffle program installation. Waffle's package installer
 * adds the executable registration, generic preview1 adapter and argv0 launch policy.
 */
export interface PythonProgram {
  readonly name: "python";
  readonly path: typeof PYTHON_PATH;
  readonly argv0: typeof PYTHON_ARGV0;
  readonly source: () => Promise<Uint8Array>;
  readonly prepared?: PreparedReceipt;
  dispose(): Promise<void>;
}

async function interpreter(options: PythonOptions): Promise<Uint8Array> {
  if (options.source instanceof Uint8Array) return options.source;
  if (options.source) return options.source();
  const url = new URL(
    options.wasmUrl ?? new URL("../assets/python.wasm", import.meta.url),
    globalThis.document?.baseURI ?? import.meta.url,
  );
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Python interpreter fetch failed: ${url} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

function cachedLoad(load: () => Promise<Uint8Array>): () => Promise<Uint8Array> {
  let pending: Promise<Uint8Array> | undefined;
  return () => {
    if (pending) return pending;
    const attempt = load();
    pending = attempt;
    void attempt.catch(() => {
      if (pending === attempt) pending = undefined;
    });
    return attempt;
  };
}

function preparedFor(options: PythonOptions): { readonly prepared?: PreparedReceipt } {
  if (options.prepared) return { prepared: options.prepared };
  if (options.source || options.wasmUrl) return {};
  return { prepared: packagedPrepared };
}

/** Create lazy CPython source and stdlib preparation without creating a Runtime. */
export function createPythonProgram(
  runtime: PythonRuntime,
  options: PythonOptions = {},
): PythonProgram {
  const payload = createPythonPayload(runtime, options);
  return {
    name: "python",
    path: PYTHON_PATH,
    argv0: PYTHON_ARGV0,
    source: cachedLoad(() => payload.load(() => interpreter(options))),
    ...preparedFor(options),
    dispose: () => payload.dispose(),
  };
}

/** Adapt the family-owned payload to Waffle's generic lazy installer contract. */
export function createPythonPackage(
  runtime: PythonRuntime,
  options: PythonOptions = {},
): ProgramCatalog {
  const program = createPythonProgram(runtime, options);
  return defineProgramPackage({
    name: program.name,
    programs: [
      {
        path: program.path,
        aliases: ["/usr/bin/python3", "/bin/python3"],
        argv0: program.argv0,
        source: program.source,
        ...(program.prepared ? { prepared: program.prepared } : {}),
      },
    ],
    dispose: program.dispose,
  });
}
