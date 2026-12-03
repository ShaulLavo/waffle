# Relay conformance

Server-agnostic rows for relay protocol v1. A launcher starts the server under test from a config file, reads its ready line, log events and loopback `/diagnostics`, and stops it under a hang cap. `WAFFLE_RELAY_CONFORMANCE_SERVER=typescript` (default; `WAFFLE_RELAY_TS_RUNTIME=node|bun`) wraps today's server. `native` spawns `WAFFLE_RELAY_SERVER_BIN serve --config <file>` and never builds.

Every row asserts its outcome (bytes and digest at target EOF, close code and log reason), checks cleanup, records its carrier and fails on a hang or missing evidence. Known TypeScript differences are in `divergences.json`; those rows assert the recorded result instead of skipping. Retired tests, scripts and docs are in `retired.json`.

| Command (from `packages/waffle-relay`) | Rows | Where |
| --- | --- | --- |
| `bun run test:conformance` | `meta/` (vectors, ledger, divergences, kept exports) and `rows/` (loopback, both opening and wire groups, policy, admission, bounds, slow reader, direct and kernel matrix) | Hosted CI, via `relay:check` |
| `bun run test:conformance:webtransport` | `browser/`: forced WebTransport in Playwright Chromium; needs `bun scripts/prepare-native.ts` | Local or PC heavy runner, `--class browser` |
| `bun run test:conformance:lab` | `lab/`: resolver and B1 rows in a Docker lab | PC heavy runner; set `CONFORMANCE_LAB_PREFIX` and a free `CONFORMANCE_LAB_SUBNET` |
| `bun run bench -- --gib 1` | Throughput, CPU per GiB, open latency and burst; rejects incomplete runs | PC heavy runner, `--class bench` |
| `bun conformance/bench/paired.ts --pairs 5 --candidate "…" --baseline "…" -- <bench args>` | Gate B statistic: median of per-pair ratios against an A/A noise allowance | Held host |

`CONFORMANCE_RESULTS=<file>` appends one JSON line per row (server, runtime, carriers, divergence, outcome, evidence). `CONFORMANCE_TRIALS` sets the close-integrity trial count (default 10). `bun conformance/vectors/generate.ts` rewrites the vectors from the TypeScript implementation.
