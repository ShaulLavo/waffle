import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as native from "../../proc/intrinsics.ts";

const processRoot = fileURLToPath(new URL("../../proc/", import.meta.url));
const controlCells = resolve(processRoot, "../core/control/cells.ts");
const waitAsyncModule = resolve(processRoot, "../memory/wait-async.ts");
const waitAsyncJsModule = resolve(processRoot, "../memory/wait-async.js");
const require = createRequire(import.meta.url);
const modules = readdirSync(processRoot).filter(
  (name) => name.endsWith(".ts") && name !== "intrinsics.ts",
);

/**
 * Bundle a fresh process graph with test-owned intrinsic forwarding seams.
 * Native core/filesystem modules are borrowed so descriptor/error identities stay
 * intact. Nothing replaces production globals or entries in Bun's module cache.
 */
export async function isolatedProcess() {
  const atomics = Object.create(Atomics) as typeof Atomics;
  const hooks = {
    typedArraySubarray: native.typedArraySubarray,
    typedArrayCopy: native.typedArrayCopy,
    encodeUtf8Prefix: native.encodeUtf8Prefix,
  };
  const intrinsics: Record<string, unknown> = { ...native };
  for (const key of Object.keys(native)) {
    if (!key.startsWith("atomics")) continue;
    const suffix = key.slice("atomics".length);
    const name = suffix[0]!.toLowerCase() + suffix.slice(1);
    intrinsics[key] = (...args: unknown[]) =>
      Reflect.apply(Reflect.get(atomics, name), atomics, args);
  }
  intrinsics.typedArraySubarray = (view: Uint8Array, begin?: number, end?: number) =>
    hooks.typedArraySubarray(view, begin, end);
  intrinsics.typedArrayCopy = (
    target: Uint8Array,
    offset: number,
    source: Uint8Array,
    begin: number,
    end: number,
  ) => hooks.typedArrayCopy(target, offset, source, begin, end);
  intrinsics.encodeUtf8Prefix = (text: string, capacity: number) =>
    hooks.encodeUtf8Prefix(text, capacity);
  const result = await Bun.build({
    entrypoints: ["isolated-process-entry"],
    target: "node",
    format: "cjs",
    plugins: [
      {
        name: "test-owned-process-intrinsics",
        setup(build) {
          build.onResolve({ filter: /^isolated-process-entry$/ }, () => ({
            path: "entry",
            namespace: "isolated-process",
          }));
          build.onLoad({ filter: /.*/, namespace: "isolated-process" }, () => ({
            loader: "ts",
            contents: modules
              .map(
                (name, index) =>
                  `export * as module${index} from ${JSON.stringify(resolve(processRoot, name))};`,
              )
              .concat([
                `export * as wasi from ${JSON.stringify(resolve(processRoot, "../core/wasi.ts"))};`,
              ])
              .join("\n"),
          }));
          build.onResolve({ filter: /^(?:\.\.?\/|\/)/ }, (args) => {
            const path = resolve(args.resolveDir || dirname(args.importer), args.path);
            return path.startsWith(processRoot) ||
              path === controlCells ||
              path === waitAsyncModule ||
              path === waitAsyncJsModule
              ? undefined
              : { path, external: true };
          });
          build.onLoad({ filter: /\/memory\/wait-async\.ts$/ }, () => ({
            loader: "ts",
            contents:
              'export const waitAsync = __processIntrinsics.atomicsWaitAsync;\nexport const waitAsyncBigInt = __processIntrinsics.atomicsWaitAsyncBigInt;\nexport const waitAsyncAvailable = typeof __processIntrinsics.atomicsWaitAsyncBigInt === "function";\nexport const isSharedBuffer = __processIntrinsics.isSharedArrayBuffer;\nexport const isNativeInt32Array = __processIntrinsics.isInt32Array;\n',
          }));
          build.onLoad(
            { filter: /\/proc\/(?:intrinsics\.ts|intrinsics\/core\.ts|intrinsics\/host\.ts)$/ },
            () => ({
              loader: "ts",
              contents: Object.keys(native)
                .map((key) => `export const ${key} = __processIntrinsics.${key};`)
                .join("\n"),
            }),
          );
        },
      },
    ],
  });
  if (!result.success)
    throw new AggregateError(result.logs, "Isolated process fixture bundle failed");
  const output = { exports: {} as Record<string, unknown> };
  const evaluated = new Function(
    "require",
    "module",
    "exports",
    "__processIntrinsics",
    await result.outputs[0]!.text(),
  )(require, output, output.exports, intrinsics) as Record<string, unknown> | undefined;
  const exports = evaluated ?? output.exports;
  return {
    atomics,
    hooks,
    load<T>(name: string): T {
      if (name === "wasi") return exports.wasi as T;
      const index = modules.indexOf(name.replace(/\.(?:js|ts)$/, "") + ".ts");
      if (index < 0) throw new Error(`Unknown isolated process module: ${name}`);
      return exports[`module${index}`] as T;
    },
  };
}
