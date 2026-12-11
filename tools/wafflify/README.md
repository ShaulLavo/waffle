# Measuring Wafflify

Build the release producer from the checkout under test. Set `CORPUS` to the frozen 2c inputs, `OUT` to a fresh directory, and `QUEUE` to the Linux queue executable beside its status command. Use Bun 1.4.4, Node 26 and the Playwright browsers from the lockfile.

```sh
(cd crates && cargo build --locked --release -p wafflify-cli --example measure)
producer=${CARGO_TARGET_DIR:-crates/target}/release/examples/measure
bun tools/wafflify-bench.ts "$QUEUE" "$producer" "$CORPUS" "$OUT"
bun tools/wafflify-bench.ts "$QUEUE" g4 "$CORPUS" "$OUT"
```

The first command after the build writes the static rows and measures compilation on Node, Chromium and Firefox. The second runs G4. Append a program name to either command for one program. Copy the corpus and output to the WebKit host and run each command below in its own reserved session.

```sh
bun tools/wafflify-measure.ts compile webkit "$CORPUS" "$OUT"
bun tools/wafflify-measure.ts g4 webkit "$CORPUS" "$OUT"
```

For static analysis alone use `bun tools/wafflify-measure.ts static "$producer" "$CORPUS" "$OUT"`. It reads `{dash,python,bun,git}.in.wasm` with a suspend import. Both sides include interrupt checkpoints. The plain side skips the fork pass. Each JSON file records defined functions, raw and gzip-9 bytes, native fork pass wall time, whole producer wall and CPU time, and rewind bodies above WebKit's 100,000-byte cutoff. The six functions with most loop tests and the named evaluators include all their outlined regions. Routing counts cover the first site-bearing block chain in the busiest emitted rewind loop. A null count means no such loop.

G4 also reads the pinned `*.v0.wasm`, `*.v1b.wasm`, Python zip and synchronous hosts listed in [corpus.ts](corpus.ts). Keep these trusted fixtures together. Dash and CPython use the original legacy-link controls. The bun stand-in uses its input as V0 and skips interrupt instrumentation on every arm. Git has no 2c timing workload.

Each session warms once, rotates the three arms for 48 rounds and resamples paired rounds 10,000 times. The transform passes when its upper 95% bound against V0 is at most the same session's V1b overhead plus three percentage points. Inspect the wall and Node CPU results separately. Firefox and WebKit are informational. Use a fresh output directory for each repeat to retain the raw rounds.
