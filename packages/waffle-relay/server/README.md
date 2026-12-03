# waffle-relay server

The native relay server: one static Rust binary on tokio that verifies relay tokens, applies the
destination policy and admissions, and carries guest TCP streams. Its contract is the conformance
suite in `../conformance/`; configuration and behaviour are in [`../docs/reference.md`](../docs/reference.md#native-server).
[ADR 007](../../../docs/adr/007-native-relay-server.md) records why it is Rust and why it lives here.

It serves the WebSocket carrier (`/v1/tcp`), the issuer, discovery, health, readiness and
diagnostics. WebTransport arrives in a later slice.

## Build and run

```sh
bun run --cwd packages/waffle-relay server:build        # prints the binary path
bun run --cwd packages/waffle-relay server:build -- --target x86_64-unknown-linux-musl
waffle-relay serve --config relay.json
waffle-relay serve --dev --port 0 --destination db.example,5432,127.0.0.1,5432
```

## Image

```sh
docker build -t waffle-relay:candidate --build-arg SOURCE_COMMIT=$(git rev-parse HEAD) packages/waffle-relay/server
docker run --rm -p 8787:8787 -v "$PWD/relay.json:/etc/waffle-relay/relay.json:ro" \
  -e WAFFLE_RELAY_TOKEN_SECRET waffle-relay:candidate
```

## Check

```sh
cd packages/waffle-relay/server
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
```

Cargo never runs during `bun install` or `prepare`, and nothing here enters the npm package.
