# Program size optimization

Program release routes use size-focused compiler profiles and pinned Binaryen 133.
Rust uses `opt-level="z"`, fat LTO, aborting panics and one codegen unit. Sed owns
an independent profile. Ripgrep receives the same settings in its upstream
workspace. Python's host C compilation and link use `-Oz -flto`; the native build
interpreter is unchanged. Changing compiler policy requires a new producer build,
not relabeling an accepted archive.

## Staging order

1. Preserve the named compiler output and its locale or producer proof.
2. Optimize a private snapshot with the pinned binary, explicit supported
   features, and `-Oz`. Keep scanner and syscall-wrapper bodies available for
   verification. Preserve imports, exports, memory limits and dynamic metadata.
3. Run the existing patched-libc or direct-Rust filesystem verifier against the
   actual optimized code and function indices. Import names alone are not proof.
4. Strip names from the verified candidate. When the build requests preparation,
   run Wafflify on the stripped bytes. Hash the final bytes and stage the
   program plus its `<name>-program.json` derivation.
5. Compress and pack only the finalized bytes. Pack admission checks the receipt
   chain and reads required files back from the actual archive.

The optimizer strips DWARF but emits names until verification completes. It does
not use fast-math, a closed-world assumption or disabled validation. Relocatable
objects are rejected rather than carrying stale relocation offsets into changed
code. Do not optimize dynamic payload modules without their own qualification.
Git's program is already-minified JavaScript. Base has no binary of its own.

## Tool and receipts

CI provisions Binaryen with `.github/actions/program-optimizer`. Local builders
set `WASM_OPT` to an explicitly installed Binaryen 133 Linux x64 executable. The
helper checks the exact version and executable SHA-256 on every invocation. See
`tools/program-optimize.ts` and the action for the pinned archive, digest and
complete flags. Family builds never download an optimizer.

Derivations bind the input, named optimized output, stripped bytes and any prepared output
by size and SHA-256. They record the optimizer policy, executable identity,
features, flags, environment and actual transformation source hashes. A Git commit
is provenance, not a reason to invalidate identical transformation sources after
a documentation-only commit.

## Prepare a program for distribution

The published tools use the Wasm build of Wafflify. Load it once in a Bun or
Node build script. Staging still needs the pinned Linux optimizer described above.

```ts
import { loadWafflifyPreparation, stageProgram } from "@waffle-os/runtime/tooling"

const prepare = await loadWafflifyPreparation()
stageProgram("build/app.wasm", "dist/app.wasm", {}, undefined, { prepare })
```

Import `prepared` from `dist/app-prepared.ts` in the package index and set it on
the `PackageProgram` that points to `dist/app.wasm`. Publish both files. Keep
`app-program.json` for verification. To check a staged program, pass the same
step as the fifth argument to `validateProgramDerivation` from the tooling entry.

The native CLI and Wasm build write the same receipt. Both select the interrupt
profile by inspecting the stripped bytes. Rebuild from the original compiler
output when the transform revision changes. Already prepared bytes cannot be
prepared again.

## Optional symbol sidecars

A program can opt in with `stageProgram(..., { emitSymbols: true })`. Staging then
reads subsection 1 of the named optimized candidate before deleting it, and
publishes `<name>-symbols.json` and a generated `<name>-symbols.ts` beside the
program. Symbols refer to the stripped bytes before preparation. The derivation
gains one `symbols` block binding the
sidecar to the optimizer's named output and to the extractor source.

The sidecar is compact JSON with the keys `version` (1), `source` (size and
SHA-256 of the stripped program), `named` (the named candidate), `importedFunctions`
and `names`. `names` has one entry per original function definition, in
definition order. For prepared bytes the runtime uses the receipt's function
map to find each definition. An entry is the producer's name, duplicates
included, or `null` when the producer named none. Imports carry no entry.

The reference module exports `symbols = { url, bytes, sha256 }`. Callers take the
trusted digest from it, never from the fetched sidecar. Packages expose it on its
own subpath (Coreutils: `@waffle-os/coreutils/symbols/echo`), so default imports
never reach it. Package admission requires a declared sidecar and reference to be
listed and to match the derivation, checks any compressed sidecar copies, and
refuses any sidecar a derivation does not declare.

Python retains `python-build.json` verbatim. Its separate `python-program.json`
binds that original receipt and interpreter identity to both transformation steps
and the final interpreter. Payloads, notices and licenses keep their original
identities. This does not qualify new Python compiler flags against an old
producer.
