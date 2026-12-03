# Relay conformance

Server-agnostic rows for relay protocol v1. A launcher starts the server under test from a config file, reads its ready line, log events and loopback `/diagnostics`, and stops it under a hang cap. `WAFFLE_RELAY_CONFORMANCE_SERVER=typescript` (default; `WAFFLE_RELAY_TS_RUNTIME=node|bun`) wraps today's server. `native` spawns `WAFFLE_RELAY_SERVER_BIN serve --config <file>` and never builds.

Every row asserts its outcome (bytes and digest at target EOF, close code and log reason), records its carrier and fails on a hang or missing evidence. A row owns what it starts: servers, targets, sockets and pages are torn down after the body, the row fails if any was still running, and its result line is written only after teardown. Known TypeScript differences are in `divergences.json`; those rows assert the recorded result instead of skipping. Retired tests, scripts and docs are in `retired.json`.

| Command (from `packages/waffle-relay`)                                                     | Rows                                                                                                                                                                                                        | Where                                                                             |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `bun run test:conformance`                                                                 | `meta/` (vectors, ledger, divergences, kept exports, harness, lab and gate controls) and `rows/` (loopback, both opening and wire groups, policy, admission, bounds, slow reader, direct and kernel matrix) | Hosted CI, via `relay:check`                                                      |
| `bun run test:conformance:webtransport`                                                    | `browser/`: forced WebTransport and the published client on both carriers in Playwright Chromium; needs `bun scripts/prepare-native.ts`                                                                     | Local or PC heavy runner, `--class browser`                                       |
| `bun run test:conformance:lab`                                                             | `lab/`: resolver, B1 and the real-time minute rollover in a Docker lab                                                                                                                                      | PC heavy runner; set `CONFORMANCE_LAB_PREFIX` and a free `CONFORMANCE_LAB_SUBNET` |
| `bun run bench -- --gib 1`                                                                 | Throughput, CPU per GiB, open latency and burst, with server, targets and clients in separate processes; rejects incomplete runs and saturated endpoints                                                    | PC heavy runner, `--class bench`                                                  |
| `bun conformance/bench/paired.ts --pairs 5 --candidate "…" --baseline "…" -- <bench args>` | Gate B statistic: median of per-pair ratios against an A/A noise allowance; rejects missing, non-finite or saturated reports                                                                                | Held host                                                                         |

`CONFORMANCE_RESULTS=<file>` appends one JSON line per row (server, runtime, carriers, divergence, outcome, evidence). `CONFORMANCE_TRIALS` sets the close-integrity trial count (default 10). `bun conformance/vectors/generate.ts` rewrites the vectors from the TypeScript implementation.

## External group: bun-wasm guests

The guest rows (`g5.guest.*`: PostgreSQL over TLS, HTTP and HTTPS over guest sockets, on each forced carrier) run a real bun-wasm guest, so they live in [ShaulLavo/bun-wasm](https://github.com/ShaulLavo/bun-wasm), not here. They are required for S3 acceptance and the cutover. Start the server under test with this suite's launcher, then run:

```sh
cd <bun-wasm checkout> && bun web/tests/relay-conformance/run.ts \
  --endpoint <relay URL> --token-secret-file <file> --policy <relay config JSON> --results <file.jsonl>
```

The driver takes the relay endpoint, the token secret (it mints its own tokens) and the relay config the server runs with (destinations for the PostgreSQL, HTTP and HTTPS targets, the page origin and the limits). It writes one results line per row in this suite's format. `retired.json` records the group under `external`.
