# @waffle-os/runtime

A WebAssembly runtime that lets programs share one filesystem, process tree, pipes, and loopback network in a browser tab.

## Install

```sh
bun add @waffle-os/runtime
```

## Quick start

Enable the Waffle Vite plugin in `vite.config.ts`.

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

Create one runtime in `app.ts`.

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime();
await runtime.filesystem.writeFile("/hello.txt", "hello from Waffle");
console.log(await runtime.filesystem.readText("/hello.txt"));
await runtime.dispose();
```

## Links

[Getting started](https://github.com/ShaulLavo/waffle/blob/main/docs/getting-started.md) · [Docs](https://github.com/ShaulLavo/waffle/blob/main/docs/README.md) · [Landing site](https://waffle.shaulavo.dev/)
