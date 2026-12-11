# Install program packages

A program package (`@waffle-os/base`, `@waffle-os/ripgrep`, `@waffle-os/sed`, `@waffle-os/python`, or your own WASI package) declares WASI programs and their canonical VFS paths. Installing a package writes tiny executable markers and registers metadata; nothing downloads, rewrites, or compiles until a command first runs.

Install programs and their aliases on tmpfs or diskfs. A host process can change a file without
changing the revision Waffle sees, so `installPrograms` refuses host directory targets with
`ENOTSUP`. If a host directory later covers a registered path, executing that path fails with
`EACCES` until the mount is removed. Unregistered Wasm files on the mount can still run.

## Describe a package

Export a `ProgramPackage` created with `defineProgramPackage` from `@waffle-os/runtime/programs`. Write each `wasm` URL as `new URL("./name.wasm", import.meta.url)` so bundlers emit and rewrite the asset URL automatically:

```ts
import { defineProgramPackage } from "@waffle-os/runtime/programs";

export const myTools = defineProgramPackage({
  name: "my-tools",
  programs: [
    { path: "/usr/bin/ls", aliases: ["/bin/ls"], wasm: new URL("./ls.wasm", import.meta.url) },
    { path: "/usr/bin/env", aliases: ["/bin/env"], wasm: new URL("./env.wasm", import.meta.url) },
  ],
});
```

`path` is the canonical absolute path. Each entry in `aliases` shares the same single download and compiled module. Programs declared with `wasm` or `source` run through Waffle's interrupt rewriter automatically.

A package that needs to stage extra files (such as Python's standard library) passes an async `source` loader and an optional `dispose` cleanup hook:

```ts
const pkg = defineProgramPackage({
  name: "python",
  programs: [{ path: "/usr/bin/python", argv0: python.argv0, source: python.source }],
  dispose: python.dispose,
});
```

## Install into a runtime

The simplest way is passing packages directly to `createRuntime()` or `runtime.programs.onDemand()`:

```ts
import { createRuntime } from "@waffle-os/runtime";
import { ripgrep } from "@waffle-os/ripgrep";
import { sed } from "@waffle-os/sed";

const runtime = createRuntime({
  programs: { onDemand: [ripgrep, sed] },
});

await runtime.programs.ready;
const env = { PATH: runtime.programs.path.join(":") };
```

Install program packages built for the runtime you pin: each family's `waffleHostInterface` must equal the runtime's. The release scripts enforce this when they qualify a family; the runtime does not read the integer when it loads one. See [Compatibility](../host-abi.md#compatibility) and [Preparing program packages](../program-package-builds.md).

You can also install packages manually with `installPrograms` from `@waffle-os/runtime/programs`. `options` and `options.launcher` are optional; when omitted, Waffle uses its built-in `preview1` worker (including interactive terminal propagation):

```ts
import { installPrograms } from "@waffle-os/runtime/programs";

const installation = await installPrograms(runtime, [myTools]);
console.log(installation.executables);
```

`runtime.programs.path` reflects every directory currently holding registered executables (including runtimes registered via `registerProgram`), in first-registration order.

## Failures and rollback

- Two programs in one call claiming the same path throw `ProgramConflictError` before changing any files.
- An already-registered path or a colliding non-marker file fails the call, rolls back every registration and marker created by that call, and runs package `dispose` hooks. Matching markers left on persistent storage by an earlier page load are reused cleanly.
- A fetch, `source()`, or compile failure fails only that execution (`EIO` for failed fetch, `ENOEXEC` for invalid Wasm). Later runs retry cleanly.
- The built-in `preview1` launcher has no thread workers. When it runs a program whose source passes threaded validation (`wasi:thread-spawn` with shared memory), directly or as the interpreter of a package script without a `launch` hook, each execution fails with `ENOEXEC` before starting a guest Worker. Preloading still compiles the program and ends `loaded`. A custom launcher, a package `launch` hook or your own `launchInterpreter` chooses its own route instead. Source that fails threaded validation fails as invalid Wasm.

## Uninstall

`installation.dispose()` (or `handle.remove()` on a `runtime.programs` entry) stops new launches immediately, removes unchanged owned markers atomically, waits for running processes of those programs to stop physically, runs each package's `dispose` hook once, and releases the paths.
