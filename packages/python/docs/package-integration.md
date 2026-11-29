# Install Python on the caller's runtime

`installPython` from `@waffle-os/python/install` installs the package through the public
`waffle/programs` installer. The caller supplies its existing `Runtime` and generic
preview1 launcher. The family creates no runtime, worker or process service.

```ts
import { installPython } from "@waffle-os/python/install";
const python = await installPython(runtime, { launcher });
// Spawn /usr/bin/python through the caller's existing process controller.
await python.dispose();
```

Unmodified CPython links Waffle's shared Preview 1 command-cwd startup object
(`waffle-command-cwd.o`), so startup reads `runtime_proc.cwd` directly into libc before
constructors and `main`. `createPythonPackage` installs no launcher override: ordinary
`env.PWD`, other environment entries, argv, and descriptor bindings pass through unchanged
to the caller's generic preview1 launcher (which sets only the interpreter's required
argv0).

For explicit composition, `createPythonPackage` exports the exact `ProgramPackage` shape:
lazy `source`, canonical `/usr/bin/python`, interpreter `argv0`, and payload disposal.

## Stage an accepted producer artifact

The producer's output directory is an intermediate artifact. The staging helper verifies
the externally accepted producer receipt SHA-256, pinned unmodified CPython identity,
shared command-cwd startup admission (`python-cpython-c` / `waffle-command-cwd.o`),
all 2,650 payload entries, interpreter admission and memory cap, and the receipt's asset
hashes before copying anything. The original `python-build.json` remains byte-identical;
consumer qualification records the current Waffle source separately. Staging optimizes a
private snapshot with pinned Binaryen, verifies the actual named optimized code, then
removes its names. `python-program.json` binds that two-step chain and final hash/size
to the unchanged producer receipt and original interpreter identity. It does
not identify the staging runtime as a new producer.

```sh
bun run --cwd packages/python prepare:package --receipt-sha256 HEX /path/to/accepted-artifact
```

The public defaults read `assets/python.wasm` and `assets/python-stdlib.json`. Packing
checks the staged interpreter, payload files, notices, licenses, original receipt and final-program derivation receipt.
It does not rebuild CPython. Disposal waits for admitted processes, removes only owned
unchanged payload files, and preserves borrowed identical files and caller data.
