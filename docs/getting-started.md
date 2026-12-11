# Getting started

Add Waffle to a Vite app, write a file to its shared filesystem, and run a WASI command from `@waffle-os/base`.

## 1. Install

```sh
bun add @waffle-os/runtime @waffle-os/base
```

## 2. Add the Vite plugin

Add `waffle()` to `vite.config.ts`. In dev and preview it sends the `COOP`, `COEP`, and `CORP` headers that `SharedArrayBuffer` needs, excludes Waffle packages from `optimizeDeps`, and bundles workers into single files for WebKit.

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";
export default defineConfig({ plugins: [waffle()] });
```

## 3. Boot a runtime and run a command

Create one runtime per page with `createRuntime()`. Programs in `@waffle-os/base` install as markers and fetch or compile on first run.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";

const runtime = createRuntime({ programs: { onDemand: [base] } });

try {
  await runtime.filesystem.writeFile("/hello.txt", "alpha\nhello from waffle\n");
  const { stdout, exit } = await runtime.run("/usr/bin/grep", ["waffle", "/hello.txt"]);
  console.log(new TextDecoder().decode(stdout.bytes).trim(), exit);
} finally {
  await runtime.dispose();
}
```

This logs `hello from waffle` and `{ kind: "exited", code: 0, status: 0 }`.

## Persistence and browser support

The default filesystem lives in memory and resets on reload. Pass `filesystem: { storage: "indexeddb", name: "my-workspace" }` for IndexedDB persistence across reloads, covered in [Persist the filesystem](guides/persist-the-filesystem.md). Call `await probeRuntimeSupport()` from `@waffle-os/runtime` before booting to check module worker and `SharedArrayBuffer` support.

## Non-Vite bundlers and production headers

For `Bun.build`, `esbuild`, or production hosting, see [Bundlers and production headers](guides/bundlers.md) for explicit `@waffle-os/runtime/workers/*` entries and cross-origin isolation headers.

## Run on Node

Node runs the same filesystem, process owner and guest Workers on `worker_threads`. Pass `nodeWorkers()` from `@waffle-os/runtime/adapter/node` as the runtime's Worker sources and use memory storage:

```ts
import { createRuntime } from "@waffle-os/runtime";
import { nodeWorkers } from "@waffle-os/runtime/adapter/node";

const workers = nodeWorkers();
const runtime = createRuntime({ filesystem: { storage: "memory" }, workers });
try {
  await runtime.filesystem.writeFile("/hello.txt", "hello from node\n");
} finally {
  await runtime.dispose();
  await workers.exited();
}
```

Each `nodeWorkers()` call owns its threads, and `exited()` settles once all of them have ended. Node has no browser Worker, so a runtime that leaves out one of these sources fails with a `TypeError` naming the missing `workers` key, and so does a source given as a URL rather than a Worker factory. Node 26 is the tested version.

## Next steps

- [Run an installed Wasm command](guides/run-an-installed-command.md): stream stdin and stdout, send signals, and set deadlines.
- [Persist the filesystem](guides/persist-the-filesystem.md): persist files across reloads.
- [Programs and userland](programs.md): browse `@waffle-os/base` and opt-in packages such as `git`, `python`, `jq`, `awk`, and `bsdtar`.
- [How Waffle works](concepts.md), [Architecture and package map](architecture.md), [Host ABI](host-abi.md), and [Troubleshooting](troubleshooting.md).
