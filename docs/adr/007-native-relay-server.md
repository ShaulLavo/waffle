# ADR 007: Native relay server

## Status

Accepted on 2026-12-03. The server lands in later pull requests; this record fixes where it lives and
what it must pass.

## Context

`@waffle-os/relay` contains the browser clients for guest TCP (`createRelayConnect`), the token minter
and a Node server. The server is the other half of the kernel's outbound connector
([ADR 006](006-outbound-tcp-through-an-injected-connector.md)): it carries guest TCP streams over
WebSocket or WebTransport under protocol v1 ([reference](../../packages/waffle-relay/docs/reference.md)).
It is kernel scope, not an application protocol. The Node server depends on a native WebTransport addon
with its own build and lifecycle machinery. Later guest UDP needs the same server.

## Decision

- **Language.** The relay server is a Rust binary on tokio, named `waffle-relay`. This authorizes Rust
  for this binary only. Clients, client-side protocol code and `mintRelayToken` stay TypeScript. The
  server verifies tokens against shared vectors.
- **Location.** It lives in `packages/waffle-relay/server/` as its own Cargo workspace, with its own
  lockfile and a toolchain file pinned to Waffle's Rust version plus the musl targets. One pull request
  can change both halves of the protocol and test them together.
- **Separation.** The server directory is outside the npm package's `files` and outside `prepare`. No
  consumer install path runs Cargo: not the npm install, not the Git dependency's `prepare`, not a
  bun-wasm or sprockt install. Browser bundles, size gates and the ADR 005 network artifact's cache keys
  do not change.
- **Distribution.** Release assets and a container image, never npm. Each release attaches static
  per-architecture musl binary tarballs with SHA-256 files. The image is published and consumed by
  digest. A license inventory for the binary's dependencies ships with both.
- **Contract.** `packages/waffle-relay/conformance/` is the contract. It drives any server through a
  launcher, and the native launcher runs the binary named by `WAFFLE_RELAY_SERVER_BIN` without building
  it. One package script builds that binary and every caller uses it. The TypeScript server passes the
  suite first; the native server must pass the same rows before it replaces it.
- **Scope.** The native server speaks TCP over WebSocket and WebTransport only. The HTTP fetch relay
  (`createRelayFetch`, `/v1/fetch`) and the Cloudflare Worker adapter are deleted at cutover, together
  with the TypeScript server.

## Consequences

- Protocol v1 stays the wire contract, with no new codes.
- CI gains one path-filtered job with a Cargo cache that builds the binary once for the conformance
  suite and the browser tests.
- The Safari runner builds the same script for the Mac's own target. That binary serves loopback tests
  only and never ships.
- Guest UDP and DNS through the relay are decided in [ADR 008](008-guest-udp-and-dns-through-the-relay.md).
