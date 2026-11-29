# Getting started

In this guide you install `@waffle-os/runtime`, create a single runtime on a browser page, write a file into its shared filesystem, and run a real WASI program from `@waffle-os/base`.

Waffle is a browser OS kernel library. Your application creates one runtime with `createRuntime()`. Shells, language runtimes, and Unix utilities borrow that runtime instead of bringing separate filesystems or process tables.

## Prerequisites

Waffle uses `SharedArrayBuffer` and dedicated module workers so guest WASI calls stay synchronous. Your dev server and production host must send cross-origin isolation headers over HTTPS or `localhost`:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: same-origin`

To check browser support before booting a runtime, call `probeRuntimeSupport()` from `@waffle-os/runtime`:

```ts
import { probeRuntimeSupport } from "@waffle-os/runtime";

const support = await probeRuntimeSupport();
if (!support.worker || !support.sharedArrayBuffer) {
  throw new Error("Cross-origin isolation and module workers are required");
}
```

## Quick start with Vite (recommended)

Install the runtime and Vite:

```sh
bun add @waffle-os/runtime
bun add -d vite
```

> These examples use the host interface 4 entry points (`@waffle-os/runtime/vite` and `@waffle-os/runtime/workers/*`) on `main` (expected published version `@waffle-os/runtime` `0.0.161` on npm). Until `0.0.161` publishes to npm (published `0.0.160` targets host interface 3), prepare a local checkout of `main` (`bun install --frozen-lockfile && bun run prepare:package`) before pointing `package.json` at the prepared local package.

Waffle's Vite plugin configures three things automatically:

1. Injects `COOP`, `COEP`, and `CORP` headers on dev and preview responses, including `304 Not Modified` responses where static `server.headers` fails in Safari.
2. Excludes Waffle packages from `optimizeDeps` so Vite bundles internal `new Worker(new URL(..., import.meta.url))` calls cleanly.
3. Disables worker code splitting (`codeSplitting: false` on Vite 8 Rolldown, `inlineDynamicImports: true` on Vite < 8) to avoid WebKit's split-worker double-evaluation bug.

Create `vite.config.ts`:

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({
  plugins: [waffle()],
});
```

Create `index.html`:

```html
<!doctype html>
<html lang="en">
  <meta charset="utf-8" />
  <title>Waffle example</title>
  <body>
    <script type="module" src="/app.ts"></script>
  </body>
</html>
```

Zero manual `?worker&url` imports are needed. Create `app.ts`:

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime();
try {
  await runtime.filesystem.writeFile("/hello.txt", "hello from Waffle");
  const bytes = await runtime.filesystem.readFile("/hello.txt");
  document.body.textContent = new TextDecoder().decode(bytes);
} finally {
  await runtime.dispose();
}
```

Start Vite (`bun run vite`) and open the printed URL. The page displays `hello from Waffle`. Because the page only touches the filesystem, Waffle starts only the filesystem worker; the process supervisor and network stack stay unloaded.

The runtime starts with an in-memory filesystem (`mode: "memory"`). For persistent IndexedDB storage across reloads, pass `filesystem: { mode: "fast", name: "my-workspace" }` as shown in [Persist the filesystem](guides/persist-the-filesystem.md).

## Run a WASI command

Install the permissive base utility bundle (`@waffle-os/base`, 35 MIT/BSD commands) to run real Unix commands inside the same runtime:

```sh
bun add @waffle-os/base
```

> `@waffle-os/runtime` on host interface 4 requires matching host-interface-4 program packages (published `0.0.24` tarballs on npm target host interface 3). Until the matching program release publishes, prepare the runtime and the five `@waffle-os/base` families (`coreutils`, `findutils`, `grep`, `ripgrep`, `sed`) from a checkout of `main`, pack their tarballs, and map all seven packages via local `file:` dependencies and `overrides` so `@waffle-os/base`'s workspace/release dependencies resolve locally (automated by `bun run programs:packed`; see [Preparing program packages](program-package-builds.md#verify-the-actual-runtime-and-packed-consumer)).

```ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";

const runtime = createRuntime({
  programs: { onDemand: [base] },
});

try {
  await runtime.filesystem.writeFile("/hello.txt", "hello from Waffle\n");
  const text = await runtime.filesystem.readText("/hello.txt");
  const { stdout, exit } = await runtime.run("/usr/bin/tr", ["a-z", "A-Z"], {
    stdin: new TextEncoder().encode(text ?? ""),
  });
  document.body.textContent = new TextDecoder().decode(stdout.bytes).trim();
  console.log(exit);
} finally {
  await runtime.dispose();
}
```

Nothing in `@waffle-os/base` downloads or compiles until `/usr/bin/tr` runs. The page displays `HELLO FROM WAFFLE` and the console prints `{ kind: "exited", code: 0, status: 0 }`.

## Non-Vite bundlers (`Bun.build`, `esbuild`, custom hosts)

If your bundler does not automatically bundle `new Worker(new URL(..., import.meta.url))` from inside `node_modules`, build Waffle's explicit worker entry points (`@waffle-os/runtime/workers/fs`, plus `@waffle-os/runtime/workers/preview1` when you run WASI commands and `@waffle-os/runtime/workers/notification` for multi-tab notifications) and pass their URLs through `workers`:

```ts
// fs-worker.ts
import "@waffle-os/runtime/workers/fs";
```

```ts
// app.ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime({
  workers: { fs: "/fs-worker.js" },
});

try {
  await runtime.filesystem.writeFile("/hello.txt", "hello from Waffle");
  document.body.textContent = (await runtime.filesystem.readText("/hello.txt")) ?? "";
} finally {
  await runtime.dispose();
}
```

Create `public/index.html`:

```html
<!doctype html>
<html lang="en">
  <meta charset="utf-8" />
  <title>Waffle example</title>
  <body>
    <script type="module" src="/app.js"></script>
  </body>
</html>
```

Bundle the entries into `public/` with Bun:

```sh
bun build ./app.ts ./fs-worker.ts --outdir ./public --target browser --splitting
```

To also run WASI commands with `runtime.run()` or `runtime.spawn()` in a non-Vite bundle, add `preview1-worker.ts` (`import "@waffle-os/runtime/workers/preview1";`), include it in `bun build`, and pass `preview1: "/preview1-worker.js"` in `workers`.

Serve `public/` with the isolation headers:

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

Opening an HTML file directly via `file://` fails because browsers cannot attach isolation headers to local file URLs. If `crossOriginIsolated` is `false`, `createRuntime()` throws `Page runtime requires SharedArrayBuffer and cross-origin isolation`. See [Troubleshooting](troubleshooting.md) for other startup errors.

## Next steps

- [Run an installed Wasm command](guides/run-an-installed-command.md): stream stdin/stdout, send signals, and enforce deadlines.
- [Persist the filesystem](guides/persist-the-filesystem.md): survive reloads, coordinate multiple tabs with `whenBusy: "attach"`, and manage idle workspaces.
- [Programs and userland](programs.md): browse `@waffle-os/base` and opt-in packages (`jq`, `awk`, `bsdtar`, `python`, `git`, `diffutils`).
- [How Waffle works](concepts.md): ownership model, shared memory, and why Waffle avoids CPU emulation.
- [Architecture and package map](architecture.md) and [Host ABI](host-abi.md): full subsystem and ABI references.
