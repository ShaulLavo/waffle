# ADR 009: Rust for WebAssembly tooling

## Status

Accepted on 2026-12-10. The crate lands in later pull requests. This record fixes its language,
its shape, and the gate for deleting the TypeScript rewriter.

## Context

Waffle reads and rewrites guest WebAssembly in three places:

- admission checks a binary before it runs;
- interrupt instrumentation adds the polls that let the kernel stop a busy guest;
- the planned Wafflify pass adds the cloneable continuations behind `fork()`.

Admission and interrupt instrumentation are TypeScript today.
`packages/waffle/interrupt/rewriter-internal.ts` carries its own Wasm decoder and encoder.
`packages/waffle/interrupt/admitted-store.ts` caches rewritten modules in the page's Cache Storage,
so repeat launches skip the rewrite.

Every program package this repository builds ([program release](../program-release.md)) pays that
rewrite on its first launch in each browser, although the program is known when the package is
built. `wasmparser` and `wasm-encoder` already decode, validate and encode the binary format,
including the exception handling and SIMD proposals the rewriter tracks by hand. Wafflify needs
them regardless.

## Decision

- **Language.** Code that reads or rewrites guest WebAssembly is Rust, built on `wasmparser` and
  `wasm-encoder`. This covers admission, interrupt instrumentation and the fork continuation
  transform, whether it runs when a package is built or in the page.
- **One crate.** All of it lives in `crates/wafflify`. The core is `no_std` with
  `forbid(unsafe_code)`, so one source serves both builds.
- **Native build.** A native binary processes program packages when they are built. Each package
  records the SHA-256 of the processed bytes together with the tool's transform revision and
  profile. At launch, a binary whose bytes, revision and profile match its record is compiled
  directly, with no rewrite. A record that doesn't match fails to load and names the rebuild.
  Processed bytes can't be processed a second time, so packages are rebuilt for each transform
  revision. A binary with no record takes the runtime path.
- **Wasm build.** A `wasm32-unknown-unknown` build of the same core. No generated `.wasm` is
  checked in. The runtime loads it lazily, and only for a binary that was not
  prepared, so pay-for-use loading holds: a page that runs only prepared programs never fetches it.
- **Memory.** Unlike the network module (ADR 005), the Wasm build needs a real
  `WebAssembly.Memory` large enough for an input binary and its output. That memory is not shared,
  has a fixed declared maximum, and the page ledger records it at that maximum
  ([shared memory](../shared-memory.md)). The benchmark gate measures it on WebKit.
- **Builds by place.**
  - The Wasm form follows ADR 005's split. Source preparation builds it with the pinned Rust
    toolchain. CI builds it once, and prepared archives carry it with its checksum. A consumer
    verifies it before installing and never runs Cargo.
  - The native binary is built only in this repository's program build and CI. No consumer install
    builds or runs it.
  - Shared CI artifacts builds the Wasm driver once on an exact cache miss. Each package
    preparation job verifies the same three files before installation. The path-filtered Rust
    job checks both targets and compares that module with the native CLI built by its tests.
    Release restores and verifies the exact cache entry before packaging.
- **TypeScript stays at the edges.** The loader for the Wasm build, the prepared-hash check, the
  host imports and the process runner stay TypeScript.

## Consequences

- The TypeScript interrupt rewriter is deleted once the Rust build passes a benchmark gate. The gate
  measures rewrite throughput, first, repeat and reload launch latency, and download size, for dash,
  git and CPython. First launch and download size for unprepared binaries may come out worse, since
  the tool must be fetched and compiled. Those rows are reported, but they don't block. If the Rust
  build is slower on any other row, the deletion waits for an explicit decision. The deletion covers:
  - `rewriter-internal.ts` and `rewriter.ts`, `INTERRUPT_REWRITER_REVISION` and its pin test;
  - the TypeScript rewrite step in `loader-internal.ts`.
- The page caches stay. These are the in-page compiled-module cache and the Cache Storage store in
  `admitted-store.ts`. The store holds the Rust tool's output, keyed by input SHA-256, tool revision
  and profile, so repeat launches and reloads of an unprepared binary skip the tool.
- Until cutover, the runtime uses TypeScript for unprepared binaries by default. The
  `testing/interrupt` cache can opt in to the Wasm driver for comparison. Prepared programs
  skip both rewriters.
