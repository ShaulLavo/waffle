# Prepare programs with Wafflify in WebAssembly

Approved. [ADR 009](../docs/adr/009-rust-for-wasm-tooling.md) sets the cutover gate.

## Existing code and ownership

The native driver calls `wafflify::process` and writes a JSON receipt. The runtime
checks the receipt before consulting its module cache. The program tools already
accept a synchronous preparation step after stripping names. Package preparation
copies those tools into the runtime for Bun and emits the matching Node entry.

Keep the transform in the safe core. Share receipt serialization and the cutoff
decision between drivers. The Wasm driver owns the byte buffers for one call.
The loader caches compilation, copies out the processed bytes and receipt, then
drops the instance. A page using the loader must reserve the private memory's
declared maximum before instantiation. Standalone build tools have no page.

## Threat model & non-goals

Guest bytes are untrusted. Enforce the core input limit before copying, keep
the tool free of host imports, and reject processing errors without publishing
partial output. A fresh instance isolates traps and releases references to grown
memory. Build inputs and the archive are trusted. Verify the artifact against
the producer's source identity and checksum before rebuilding Node output.
A checksum detects damage. It cannot authenticate a replacement archive.

Keep the TypeScript runtime default, admitted-module cache keys and prepared path.
Guest ABI, revision changes and downstream adoption remain out of scope.
Deleting the TypeScript rewriter still requires the launch and throughput measurements in ADR 009.

## Prior art

Waffle's network build supplies the producer and prebuilt verification split.
Its standalone loader uses streaming compilation and a file adapter. The
[wasm-tools](https://github.com/bytecodealliance/wasm-tools) parser and encoder
already back the core. [Binaryen](https://github.com/WebAssembly/binaryen)'s
wasm2js translation avoids a Wasm memory for networking. Here a bounded Wasm
memory lets the native and browser drivers run the same binary processing code
without a translator or generated bindings.

## Delivery and checks

1. Ship the driver, lazy loader and verified asset. Compare both profiles and a
   fork input against the native CLI, exercise failure and retry, and check
   that prepared programs need no fetch. Measure raw and compressed bytes and
   paired rewrite times on dash and Git.
2. Expose the preparation step through the packaged tools. Check a packed
   consumer in Bun and Node, including derivation validation, the generated
   receipt module, symbols and rejection of tampering.

## CI ownership

Shared CI artifacts is the only release-mode Wasm producer. Core always prepares
the package, including on a documentation change, so the module must be available
regardless of which optional jobs run. Use the producer's digest of the pinned
toolchain, manifests, lock, Rust sources and linker inputs as the exact cache key.
The runner's Node can compute it and verify a hit without setting up Bun or Rust.
Install the wasm32 toolchain once when the network or Wafflify cache misses.

Upload the verified module, SHA-256 and input stamp together. Core, Programs,
the two browser jobs and the focused Wafflify tests each download that group
once. Verify the input stamp and checksum before preparation, including Core's
raw network installation check. Require prebuilt mode through the rest of each
job. The relay image tests install with scripts disabled and only use networking.
Release restores the exact cache after successful main CI and fails closed on
a missing or damaged entry.

The path-filtered Rust job owns native tests and Clippy for both targets. It
compares the transferred module to the native CLI built by the test invocation.
Check the warm and cold job paths, stale input and missing file refusals, and
record local build and verification costs separately from hosted transfer time.

## Package layout and memory

Both loaders resolve `./wafflify.wasm` relative to their own module. Bun loads
`interrupt/wafflify.ts` and Node loads `dist/interrupt/wafflify.js`. Removing
either Wasm file from a packed install breaks just that entry. The two copies
add 3,071,938 bytes before compression. Recompressing the same tar at gzip
level 9 with and without those entries measured a difference of 862,599 bytes.
A page using the opt-in cache fetches one copy on its first unprepared miss.

A single pass on the 6,231,466-byte CPython input used 2,319 of 4,096 pages
and produced a valid 15,422,400-byte module. This measures one instance.
The WebKit study still needs to measure consecutive calls before collection
and determine how to handle a driver trap. Keep the TypeScript default in
place until the full benchmark gate in ADR 009 is settled.
