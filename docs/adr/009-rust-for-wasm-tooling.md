# ADR 009: Rust for WebAssembly tooling

## Status

Accepted on 2026-12-10. The crate lands in later pull requests; this record fixes its language, shape
and the gate for deleting the TypeScript rewriter.

## Context

Waffle reads and rewrites guest WebAssembly in three places: admission checks a binary before it runs,
interrupt instrumentation adds the polls that let the kernel stop a busy guest, and the planned Wafflify
pass adds the cloneable continuations behind `fork()`. Admission and interrupt instrumentation are
TypeScript today. `packages/waffle/interrupt/rewriter-internal.ts` carries its own Wasm decoder and
encoder, and `packages/waffle/interrupt/admitted-store.ts` caches rewritten modules in the page's
Cache Storage so repeat launches skip the rewrite.

Every registry program pays that rewrite on its first launch in each browser, although the program is
known at build time. `wasmparser` and `wasm-encoder` already cover the binary format, including the
exception handling and SIMD proposals the rewriter tracks by hand. Wafflify needs them regardless.

## Decision

- **Language.** Build-time and compile-time tooling that reads or rewrites WebAssembly is Rust, built
  on `wasmparser` and `wasm-encoder`. This covers admission, interrupt instrumentation and the fork
  continuation transform.
- **One crate.** All of it lives in `crates/wafflify`. The core is `no_std` with
  `forbid(unsafe_code)`, so one source serves both builds.
- **Native build.** A native binary processes registry programs at build time. They ship processed,
  pinned by hash, and launch without a runtime rewrite.
- **Wasm build.** A `wasm32-unknown-unknown` build is compiled from source at `prepare`; no generated
  `.wasm` is checked in. The runtime loads it lazily, and only for a binary that was not prepared, so
  pay-for-use loading holds: a page that runs only prepared programs never fetches it.
- **TypeScript stays at the edges.** The loader for the Wasm build, its host imports and the process
  runner stay TypeScript.

## Consequences

- The TypeScript interrupt rewriter (`packages/waffle/interrupt/rewriter-internal.ts`) and the admitted
  module store are deleted once the Rust build passes a benchmark gate: rewrite throughput, first and
  repeat launch latency, and download size, each measured for dash, git and CPython. If the Rust build
  is slower on any of them, the deletion waits for an explicit decision.
- CI gains one path-filtered Rust job that builds the crate once for its tests and for `prepare`.
- The `prepare` toolchain already required by [ADR 005](005-lazy-rust-wasm-network.md) builds the Wasm
  form; consumers gain no new tool.
