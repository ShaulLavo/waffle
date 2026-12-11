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

Keep the current runtime default, cache keys and prepared path. No guest ABI,
revision, consumer or workflow changes. Deleting the TypeScript rewriter still
requires the launch and throughput measurements in ADR 009.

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
