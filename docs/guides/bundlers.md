# Bundlers and production headers

Vite apps use the `waffle()` plugin from `@waffle-os/runtime/vite` in development and preview. For `Bun.build`, `esbuild`, or production hosting, configure the cross-origin isolation headers on your server and pass explicit worker URLs when your bundler does not bundle `new Worker(new URL(..., import.meta.url))` from inside `node_modules`.

## Production isolation headers

Waffle runs guest WASI calls synchronously inside module workers using `SharedArrayBuffer`. Your production host must serve the page over HTTPS or `localhost` with these three headers on every document and worker response, including `304 Not Modified` responses for Safari:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: same-origin`

Opening a page over `file://` fails because local file URLs carry no HTTP headers. When `crossOriginIsolated` is `false`, `createRuntime()` throws `Page runtime requires SharedArrayBuffer and cross-origin isolation`.

Call `probeRuntimeSupport()` before booting if you want to check worker and `SharedArrayBuffer` support first:

```ts
import { probeRuntimeSupport } from "@waffle-os/runtime";

const support = await probeRuntimeSupport();
if (!support.worker || !support.sharedArrayBuffer) {
  throw new Error("Cross-origin isolation and module workers are required");
}
```

## Non-Vite bundlers

When your bundler does not rewrite internal `new Worker(new URL(..., import.meta.url))` calls inside `@waffle-os/runtime`, build Waffle's worker entry points separately and pass their served URLs through `createRuntime({ workers })`.

| `workers` key | Entry point | When you need it |
| --- | --- | --- |
| `fs` | `@waffle-os/runtime/workers/fs` | Always. Owns the shared-memory filesystem. |
| `preview1` | `@waffle-os/runtime/workers/preview1` | When calling `runtime.run()` or `runtime.spawn()` for WASI commands. |
| `notification` | `@waffle-os/runtime/workers/notification` | When guest processes park on multi-source readiness waits such as `poll_oneoff`. |
| `gpu` | `@waffle-os/runtime/workers/gpu` | When calling `runtime.display()` for WebGPU surfaces. |

Each `workers` field accepts a URL string, a `URL`, or a `() => Worker` factory.

### Example with `Bun.build`

Create thin worker entry files for the services you use:

```ts
// fs-worker.ts
import "@waffle-os/runtime/workers/fs";
```

```ts
// preview1-worker.ts
import "@waffle-os/runtime/workers/preview1";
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
  },
});
```

Bundle the app and worker entries into your static output directory:

```sh
bun build ./app.ts ./fs-worker.ts ./preview1-worker.ts --outdir ./public --target browser --splitting
```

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
