# @waffle-os/runtime

A POSIX and WASI operating-system kernel built natively for WebAssembly in the browser. A page creates one runtime; guest processes borrow its shared-memory VFS, process supervisor, pipes, Unix sockets, PTYs, loopback TCP stack, and preview router without CPU emulation.

## Install

```sh
bun add @waffle-os/runtime @waffle-os/base
```

## Quick start (Vite)

Enable the Waffle Vite plugin in `vite.config.ts` for automatic COOP/COEP/CORP headers and single-file WebKit-safe workers:

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

Create one runtime and run a WASI command in `app.ts`:

```ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";

const runtime = createRuntime({
  programs: { onDemand: [base] },
});

try {
  await runtime.filesystem.writeFile("/hello.txt", "hello from waffle\n");
  const { stdout } = await runtime.run("/usr/bin/tr", ["a-z", "A-Z"], {
    stdin: await runtime.filesystem.readFile("/hello.txt"),
  });
  console.log(new TextDecoder().decode(stdout.bytes).trim());
} finally {
  await runtime.dispose();
}
```

## Entry points

| Subpath | Purpose |
| --- | --- |
| `@waffle-os/runtime` | `createRuntime()`, `probeRuntimeSupport()`, filesystem, `spawn()` / `run()`, signals, memory budgets |
| `@waffle-os/runtime/vite` | Vite plugin for isolation headers and worker bundling |
| `@waffle-os/runtime/workspaces` | Idle workspace listing, seeding, recovery, and deletion without loading `runtime.ts` |
| `@waffle-os/runtime/programs` | `installPrograms()`, `defineProgramPackage()`, custom program catalogs |
| `@waffle-os/runtime/preview` | Page-side preview router for in-tab guest HTTP servers |
| `@waffle-os/runtime/preview/sw` | DOM-free Service Worker preview bridge |
| `@waffle-os/runtime/search` | Parallel worker-backed workspace text and glob search |
| `@waffle-os/runtime/network` | Standalone lazy Rust `wasm32` network module loader and `NetConnect` types |

## Links

[Getting started](https://github.com/ShaulLavo/waffle/blob/main/docs/getting-started.md) · [Docs](https://github.com/ShaulLavo/waffle/blob/main/docs/README.md) · [Status & roadmap](https://github.com/ShaulLavo/waffle/blob/main/docs/status.md) · [Website](https://waffle.shaulavo.dev/)
