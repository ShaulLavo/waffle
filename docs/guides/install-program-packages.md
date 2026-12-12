# Install program packages

A program package (`@waffle-os/base`, `@waffle-os/ripgrep`, `@waffle-os/sed`, `@waffle-os/python`, or your own WASI package) declares WASI programs and their canonical VFS paths. Installing a package writes tiny executable markers and registers metadata; nothing downloads, rewrites, or compiles until a command first runs.

## Host directory mounts

Install programs and aliases on tmpfs or diskfs. A host process can rewrite a file without
changing the revision Waffle sees, even on a mount the guest can only read. `installPrograms`
returns `ENOTSUP` if it would create a directory, write a marker or adopt one on a host mount.

A registration can never supply the code for a file that resolves to a host mount. Executable
access checks, spawn and exec return `EACCES` if the host file's revision matches a binding,
including through a hard link. They also return `EACCES` if a program has reserved the resolved
file's path or the absolute path used for lookup. Unmounting reveals the original installation.

For example, suppose a host mount covers a registered `/mnt/host/link` with a symlink to an
unregistered executable `/mnt/host/raw`. Looking up `/mnt/host/link` fails with `EACCES`. A
guest looking up `./link` relative to its live working directory at `/mnt/host` can run the bytes
in `raw`. The same applies to `/alias/link` if `/alias` points to `/mnt/host` and `/alias/link`
is unregistered. Waffle checks the final path after following symlinks, without checking every
intermediate name. If the caller supplies a working directory as a path string, Waffle joins it
to a relative name before lookup, so the absolute path check applies too.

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
