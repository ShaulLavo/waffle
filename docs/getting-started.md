# Getting started

Build a browser page that writes and reads a file in Waffle's in-memory filesystem.

## Install

```sh
bun add @waffle-os/runtime
bun add -d vite
```

Create `vite.config.ts`:

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

## Write the page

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

Create `app.ts`:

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

Start Vite with `bun run vite` and open the printed URL. The page displays `hello from Waffle`.
The plugin bundles Waffle's workers and sets the isolation headers on Vite's dev and preview
servers. For `bun run vite build`, serve `dist/` over HTTPS or localhost and set
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`
on the production page.

## Next steps

- [Run a WASI program](guides/run-a-wasi-program.md): register a program and spawn it from the page.
- [Persist the filesystem](guides/persist-the-filesystem.md): keep files between page loads.
- [Concepts](concepts.md): who owns what, and why a guest never creates its own runtime.
- The [reference index](README.md#reference) covers current filesystem modes, networking, permissions, and limits.
- [Architecture and API notes](architecture.md) and [Host ABI](host-abi.md): the full reference.
- [Development](development.md): repository setup and checks.
