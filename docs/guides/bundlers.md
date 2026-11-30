# Bundlers and production headers

Vite apps use the `waffle()` plugin from `@waffle-os/runtime/vite` in development and preview. For `Bun.build`, `esbuild`, or production hosting, configure the cross-origin isolation headers on your server and pass explicit worker URLs when your bundler does not bundle `new Worker(new URL(..., import.meta.url))` from inside `node_modules`.

## Production isolation headers

Waffle runs guest WASI calls synchronously inside module workers using `SharedArrayBuffer`. Your production host must serve the page over HTTPS or `localhost` with these three headers on every document and worker response, including `304 Not Modified` responses for Safari:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: same-origin`

Opening a page over `file://` fails because local file URLs carry no HTTP headers. When `crossOriginIsolated` is `false`, `createRuntime()` throws `Page runtime requires SharedArrayBuffer and cross-origin isolation`.

### Checking browser support before booting

In Vite or another bundler that rewrites `new Worker(new URL(..., import.meta.url))` inside `node_modules`, call `probeRuntimeSupport()` to run a live module-worker and `SharedArrayBuffer` check:

```ts
import { probeRuntimeSupport } from "@waffle-os/runtime";

const support = await probeRuntimeSupport();
if (!support.worker || !support.sharedArrayBuffer) {
  throw new Error("Cross-origin isolation and module workers are required");
}
```

In manual non-Vite builds such as `Bun.build` or `esbuild`, `probeRuntimeSupport()` cannot load its internal probe worker and returns `{ worker: false, sharedArrayBuffer: false }` even on an isolated page. Check isolation directly on the page instead:

```ts
if (
  !globalThis.crossOriginIsolated ||
  typeof SharedArrayBuffer !== "function" ||
  typeof Worker !== "function"
) {
  throw new Error("Cross-origin isolation, SharedArrayBuffer, and Worker are required");
}
```

## Non-Vite bundlers

When your bundler does not rewrite internal `new Worker(new URL(..., import.meta.url))` calls inside `@waffle-os/runtime`, build Waffle's worker entry points separately and pass their served URLs through `createRuntime({ workers })`.

| `workers` key | Entry point | When you need it |
| --- | --- | --- |
| `fs` | `@waffle-os/runtime/workers/fs` | Always. Owns the shared-memory filesystem. |
| `preview1` | `@waffle-os/runtime/workers/preview1` | Whenever calling `runtime.run()` or `runtime.spawn()` for WASI commands. |
| `notification` | `@waffle-os/runtime/workers/notification` | Required alongside `preview1` for every built-in Preview 1 launch. Relays readiness wakeups such as `poll_oneoff`. |
| `gpu` | `@waffle-os/runtime/workers/gpu` | When calling `runtime.display()` for WebGPU surfaces. |

Each `workers` field accepts a URL string, a `URL`, or a `() => Worker` factory.

### Example with `Bun.build`

Create thin worker entry files for the services you use. Running WASI commands requires `fs`, `preview1`, and `notification`:

```ts
// fs-worker.ts
import "@waffle-os/runtime/workers/fs";
```

```ts
// preview1-worker.ts
import "@waffle-os/runtime/workers/preview1";
```

```ts
// notification-worker.ts
import "@waffle-os/runtime/workers/notification";
```

Pass their served URLs to `createRuntime()`:

```ts
// app.ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";

const runtime = createRuntime({
  programs: { onDemand: [base] },
  workers: {
    fs: "/fs-worker.js",
    preview1: "/preview1-worker.js",
    notification: "/notification-worker.js",
  },
});
```

Bundle the app and worker entries into your static output directory, then copy each program `.wasm` binary from `@waffle-os/base` into `./public/dist/`:

```sh
bun build ./app.ts ./fs-worker.ts ./preview1-worker.ts ./notification-worker.ts --outdir ./public --target browser --splitting
bun -e '
import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { base } from "@waffle-os/base";

mkdirSync("./public/dist", { recursive: true });
for (const program of base.programs) {
  if (!("wasm" in program) || !program.wasm) continue;
  const source = fileURLToPath(program.wasm);
  copyFileSync(source, join("./public/dist", basename(source)));
}
'
```

`Bun.build` leaves each package's `new URL("../dist/<name>.wasm", import.meta.url)` expression in the bundle and does not emit the `.wasm` files. Reading `base.programs` resolves each transitive family's `.wasm` file under both hoisted and isolated `node_modules` linkers and copies it into `./public/dist/` so `/dist/<name>.wasm` serves under `./public` with the same isolation headers.

Serve the output directory and attach the three isolation headers to every response:

```ts
// serve.ts
Bun.serve({
  port: 8080,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const file = Bun.file("./public" + (path === "/" ? "/index.html" : path));
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(file, {
      headers: {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  },
});
```

## Vite plugin options

`waffle()` from `@waffle-os/runtime/vite` accepts three optional flags:

- `isolationHeaders: false` disables dev and preview header injection when your proxy sets them.
- `singleFileWorkers: false` leaves Vite's default worker chunking intact. Keep the default enabled if you support Safari or WebKit, which double-evaluates split module workers.
- `excludeOptimizeDeps: [...]` appends extra package names to Vite's `optimizeDeps.exclude` list alongside Waffle packages.

See [Troubleshooting](../troubleshooting.md) for startup errors and worker boot failures.
