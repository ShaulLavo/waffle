import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import * as native from "../../proc/intrinsics.ts";
import { ProcessError } from "../../proc/types.js";
import type * as Pipes from "./pipes-isolated-entry.ts";

const entry = fileURLToPath(new URL("./pipes-isolated-entry.ts", import.meta.url));
// Worker entries import this fixture dynamically so they can register onmessage
// before Bun dispatches the first message during the asynchronous build.
const bundle = await Bun.build({
  entrypoints: [entry],
  target: "node",
  format: "cjs",
  plugins: [
    {
      name: "test-owned-pipe-intrinsics",
      setup(build) {
        build.onLoad({ filter: /\/proc\/intrinsics\.ts$/ }, () => ({
          loader: "ts",
          contents: Object.keys(native)
            .map((key) => `export const ${key} = pipeIntrinsics.${key};`)
            .join("\n"),
        }));
        build.onLoad({ filter: /\/proc\/types\.ts$/ }, () => ({
          loader: "ts",
          contents: "export const ProcessError = pipeProcessError;",
        }));
      },
    },
  ],
});
if (!bundle.success) throw new AggregateError(bundle.logs, "Isolated pipe bundle failed");
const source = await bundle.outputs[0]!.text();

/**
 * Evaluate the actual pipes implementation with test-owned forwarding imports.
 * Production imports remain untouched, and neither globals nor the module cache
 * are mocked. Tests can interleave at captured-operation boundaries instead of
 * depending on guest replacements reaching private state after module capture.
 */
export function isolatedPipes() {
  const atomics = Object.create(Atomics) as typeof Atomics;
  const hooks = {
    SharedArrayBufferConstructor: native.SharedArrayBufferConstructor,
    sharedArrayBufferGrow: native.sharedArrayBufferGrow,
    typedArraySubarray: native.typedArraySubarray,
    /** Every pipe payload copy, into a ring page or out of one. */
    typedArrayCopy: native.typedArrayCopy,
    /** Named step boundaries; see pipe-interleave.ts. */
    pipePause: native.pipePause as (point: string) => void,
  };
  const captured: Record<string, unknown> = { ...native };
  for (const key of Object.keys(native)) {
    if (!key.startsWith("atomics")) continue;
    const method = key.slice("atomics".length);
    const name = method[0]!.toLowerCase() + method.slice(1);
    // Helpers built on Atomics, such as the timed `waitAsync`, keep their own definition.
    if (typeof Reflect.get(Atomics, name) !== "function") continue;
    captured[key] = (...args: unknown[]) =>
      Reflect.apply(Reflect.get(atomics, name), atomics, args);
  }
  captured.SharedArrayBufferConstructor = new Proxy(native.SharedArrayBufferConstructor, {
    construct(_target, args, newTarget) {
      return Reflect.construct(hooks.SharedArrayBufferConstructor, args, newTarget);
    },
  });
  captured.sharedArrayBufferGrow = (buffer: SharedArrayBuffer, length: number) =>
    hooks.sharedArrayBufferGrow(buffer, length);
  captured.typedArraySubarray = (view: Uint8Array, begin?: number, end?: number) =>
    hooks.typedArraySubarray(view, begin, end);
  captured.typedArrayCopy = (
    target: Uint8Array,
    offset: number,
    source: Uint8Array,
    begin: number,
    end: number,
  ) => hooks.typedArrayCopy(target, offset, source, begin, end);
  captured.pipePause = (point: string) => hooks.pipePause(point);
  const module = { exports: {} as typeof Pipes };
  runInNewContext(
    source,
    {
      module,
      pipeIntrinsics: captured,
      pipeProcessError: ProcessError,
      Error,
      RangeError,
      TypeError,
      crypto,
      console,
      queueMicrotask,
      setTimeout,
      clearTimeout,
    },
    { filename: entry },
  );
  return { pipes: module.exports, atomics, hooks };
}
