# Development

How to build, check and change Waffle. For using it, start with [Getting started](getting-started.md).

The runtime package lives in `packages/waffle`. The repository root is a private Bun workspace. Existing consumers retain their exact Git pins ([ADR 001](adr/001-install-as-an-exact-commit-git-dependency.md)). The runtime and relay are also published to npm.

## Set up

You need [Bun](https://bun.sh) and the Rust toolchain pinned in `rust-toolchain.toml`. Building the network module or wafflify for WebAssembly also needs `rustup target add wasm32-unknown-unknown`. CI uses Bun 1.4.4. From the repository root:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run prepare:package
```

`bun run build:network` builds the Rust Wasm and its translated ArrayBuffer factory with pinned npm Binaryen 132 invoked by Bun. `bun run size:network` measures its Wasm and JavaScript artifacts. Native and compiled-module tests run with `WAFFLE_TCP_MODULE=$PWD/packages/waffle/browser/net/network.wasm bun run test:network:rust`.

`bun run --cwd packages/waffle tooling/build-network.ts --verify` checks the artifact against all producer inputs, both SHA-256 checksums and the 136-slab allocator trace without running Cargo or the translator. CI restores this artifact outside `packages/waffle/dist/` and sets `WAFFLE_NETWORK_PREBUILT=1`, so missing, stale or corrupt assets fail before dist changes rather than building again.

`bun run prepare:package` writes the Node entry points under `packages/waffle/dist/`. `packages/waffle/dist/` is ignored, and CI fails if `git ls-files packages/waffle/dist` lists anything.

The compiler pin lives in `tooling/network-translator/{package.json,bun.lock}`, outside consumer dependencies. Raw source preparation provisions it into `WAFFLE_TOOL_CACHE` or the platform user cache; prepared archives carry both forms and require no compiler/download. The install drops a registry download that sends nothing for about ten seconds and lets Bun retry it, instead of waiting out its five-minute default. Set `BUN_CONFIG_HTTP_IDLE_TIMEOUT` to keep a different limit, for example behind a slow mirror or proxy. Published tool directories are immutable: corrupt ones fail and must be removed manually when unused. Concurrent cold producers validate and reuse the winner. The separate native Binaryen 133 optimizer is unchanged. The network producer runs `bun tooling/network-source-smoke.ts` to test truly raw source without ancestor dependencies; set `WAFFLE_RAW_SOURCE_SCRATCH_ROOT` to an isolated data-drive directory if needed.

[Virtual network allocation contract](network-memory.md) explains the conditional allocator bound, complete current-artifact trace and source identity.

## Check your change

CI runs these in the `package` job. Run them before you push:

```sh
bun run quality
bun run test
bun run size
```

- `bun run quality` runs lint, format check, three TypeScript configurations, the landing site's type check, unused-code detection, duplicate detection and the probes that prove each gate fails when it should. [Quality gates](quality.md) lists what each one covers.
- `bun run test` runs the unit tests. To run one file, pass its path: `bun test packages/waffle/tests/runtime-ergonomics.test.ts`.
- `bun run size` measures the core, VFS guest adapter, OPFS I/O Worker, kernel Worker, process bundle, workspaces and preview service Worker. The kernel Worker rows show what IDB and OPFS load on a page, after the first rooted handle, after the first guest, and for the install union with the page code and guest adapter. Each flow counts the static imports of its entry and selected dynamic entries once. Bun builds minified browser ESM and uses code splitting for flow rows. JavaScript is measured with gzip level 9.
- `bun run size:gpu` measures the gzip sizes of the display, GPU guest and GPU service bundles. CI combines the three measurements in the core job summary and compares each result with the pull request merge base.
- `bun run --cwd packages/waffle format` rewrites files that `bun run format:check` rejects. The formatter covers every page in `docs/`, so run it after editing Markdown.
- `bun run test:ci` checks which paths trigger which CI jobs.
- `bun run --cwd packages/waffle test:node-host` packs the runtime, installs the archive into a scratch project and runs the Node host conformance cases (`tests/node-host/cases.ts`) with Node 26. It reuses the process-group and TTY fixtures the Bun and browser suites run, so every service starts from the installed package's Worker entries.

Prepare the JS inputs, source archives, and locked Cargo crates before running
`bun run programs:tools` on a fresh checkout.

```sh
bun run programs:prepare
bun tools/prepare-program-source-archive-tests.ts
bun run programs:tools
```

The archive tests verify the cached files against the package pins and rebuild
from the extracted archives offline. Set `WAFFLE_UPSTREAM_CACHE` to reuse an
existing SHA-256-addressed source cache.

A program family's index needs its built programs. Each `src/index.ts` imports the receipt its
build writes beside every program through the package-private specifier `#prepared/<name>`.
The family's `package.json` `imports` field resolves it to `dist/<name>-prepared.ts`
(`assets/python-prepared.ts` for Python), so until the family is built the index fails to load.
Build the family with `bun run --cwd packages/<family> prepare:package`. The build prepares each
program with the `wafflify` CLI, built with Cargo from `crates/`, or the binary
`WAFFLIFY_EXECUTABLE` names.

`bun run programs:check` typechecks the family sources before any family is built: there,
`tools/tsconfig.programs.json` maps `#prepared/*` to the type stub `tools/prepared-module.d.ts`,
which declares the runtime's `PreparedReceipt`. That stub exists only for the typecheck. After a
family is built, `bun run programs:check-prepared` checks the generated modules themselves against
`PreparedReceipt`, without the stub.

## Run the browser suites

Serve Safari and iOS performance runs over HTTPS or a loopback HTTP origin. Plaintext HTTP
on a remote host changes Safari's JIT policy and makes those timings incomparable.

The browser suites need Playwright's engines. Install them once:

```sh
bunx playwright install chromium firefox webkit
```

Run one suite in one engine, or the whole matrix:

```sh
bun packages/waffle/testing/storage-browser-runner.ts chromium
bun run test:browser
```

Browser runners keep their profiles under `STORAGE_SCRATCH_ROOT`. Each runner makes its browser temporary directory, `<root>/w-XXXXXX`, under that root, and the browser needs that path within 48 bytes, so a runner started on its own allows a root of at most 39 bytes. The reporter controls make `<root>/wt-XXXXXX`, which leaves 38 bytes. Isolated-page runners make the same `<root>/w-XXXXXX` and check its length before any browser starts. On Linux, `bun run test:browser` runs every suite under a supervisor that adds its own `<root>/wb-XXXXXX` and leaves room for a control's one-letter directory below it, so there the root's real path may have at most 27 bytes, and the supervisor rejects a longer one before any suite starts. Tests that give a runner a directory of their own make it with `scratchTemplate(prefix, { layout })`, which budgets the parent for the whole path down to the browser temporary directory, so a test suite needs a shorter `STORAGE_SCRATCH_ROOT` than a single runner. When `STORAGE_SCRATCH_ROOT` is unset, runners use the system temporary directory if it fits, else `/tmp`, as on macOS, whose per-user temporary directory is too long. A `STORAGE_SCRATCH_ROOT` that is too long fails with its budget. Where `/tmp` lives in RAM, set the scratch variables (`STORAGE_SCRATCH_ROOT`, `PROGRAM_CONSUMER_SCRATCH`, `WASI_LIBC_SCRATCH_ROOT` and the like) to a disk directory before large builds and packed runs. Each runner removes its own browser profile and processes when it finishes. Other suites take `PROCESS_SCRATCH_ROOT` or `NETWORK_SCRATCH_ROOT`. `bun run test:browser` runs the full suite locally and in CI. The Chromium and Firefox runtime batches run first, followed by the serial and isolated checks. The matrix prepares the reporter bundle once, then runs reporter controls in Chromium, Firefox, and WebKit.

[Run storage tests on iOS Safari](storage-browser-runner.md) covers the native command and local reporter failure controls. [Run process recycling tests on iOS Safari](process-recycling-browser-runner.md) covers the complete process command and its failure controls.

### Run the complete notification command

The notification runner keeps all nine original lifecycle scenarios in one page. Its stock
command uses Chromium and runs once in the serial portion of the CI runtime job, without engine arguments.

```sh
bun packages/waffle/tests/notification-browser-runner.ts
STORAGE_SCRATCH_ROOT=/absolute/scratch/root IOS_UDID=<exact-simulator-uuid> \
  bun packages/waffle/tests/notification-browser-runner.ts ios-safari --result /absolute/result.json
```

The native command uses the existing page-owned host and the same scenario functions.
It retains the complete result before page retirement. Normal reporter controls check
original assertion failures and copied results. Desktop controls do not establish native
Safari acceptance.

[Host case queries and timeouts](host-case-query-timeouts.md) describes initial query binding and live body-relative deadlines for page-owned consumers.

### Run the bootstrap arrival controls

The no-guest bootstrap arrival controls run with
`bun packages/waffle/tests/bootstrap-arrival-browser-runner.ts webkit` and in the serial portion
of the CI runtime job. A held arrival response must settle before the native driver admits observation
and the next navigation. Missing arrival and real transport failure remain startup failures.

### Run the complete compiled GPU async command

The GPU async runner requires the existing normal producer output in `GPU_FIXTURE_DIR`.
It verifies receipt freshness and artifact bytes against this checkout before consumption.
It never builds or repairs a fixture. Desktop Chromium retains the designated SwiftShader flags.

```sh
GPU_FIXTURE_DIR=/absolute/path/to/fixture GPU_SCRATCH_ROOT=/absolute/scratch/root \
  bun packages/waffle/tests/gpu-async-browser-runner.ts chromium
GPU_FIXTURE_DIR=/absolute/path/to/fixture STORAGE_SCRATCH_ROOT=/absolute/scratch/root \
  IOS_UDID=<exact-simulator-uuid> \
  bun packages/waffle/tests/gpu-async-browser-runner.ts ios-safari --result /absolute/result.json
```

The native command uses the supported page-owned host and runs the same complete command
with one runtime, the original negative controls and lifetime scenarios. It measures the
actual qualification Worker first. An observed unsupported adapter remains
`status: "unsupported", compiledGuest: false`, not compiled acceptance.
Playwright WebKit is not actual Safari qualification.

### Run the low-level Rust threads proof

For the production Runtime's browser corpus and native Safari adapters, see
[Run the Runtime thread fixture](threads-runtime-runner.md).

The optional threads runner consumes an existing producer receipt and artifact. It verifies both
against the current source before opening a browser and never invokes a compiler. Run it with
Playwright's Chromium and Firefox. Its page server takes a free loopback port; set
`THREAD_BROWSER_PORT` to pin one:

```sh
THREAD_FIXTURE_DIR=/absolute/path/to/fixture PROCESS_SCRATCH_ROOT=/absolute/scratch/root \
  bun packages/waffle/tests/threads-browser-runner.ts chromium firefox
```

Add `--case pair`, `--case repeat`, or `--case nested` to run one stock Rust mode.
Every invocation first proves start-section wait32 and wait64 registration, delayed entry,
canonical pipe output, real filesystem reads, and bounded child-exit controls in that engine. A child grows the shared memory while main is
parked in wait32 or wait64. The private control route retains the captured wait buffer until its
matching clear or real host-idle event, and terminal teardown wakes the parked address.
The Rust modes check exact stdout and all child returns with native shared memory starting at
17 pages and capped at 512 pages. No growable-buffer conversion or allocator patch is used.

Prepare the same proof for actual desktop Safari without copying a checkout or installing a compiler:

```sh
THREAD_FIXTURE_DIR=/absolute/path/to/fixture \
  bun packages/waffle/tests/threads-browser-runner.ts --prepare /absolute/scratch/root/threads-safari
# Transfer that directory to a reserved Mac and start a task-owned safaridriver on port 19438.
bun /path/to/threads-safari/runner.mjs /path/to/threads-safari http://127.0.0.1:19438 0
```

The Safari runner checks packet hashes, requires desktop Safari capabilities, and deletes only
its own WebDriver session. Both runners own their loopback server and browser resources. Remove
the transferred and prepared packets after saving the small reports. Native stop requests and
host-idle receipts do not measure OS memory reclamation.

This is an internal service and guest-bridge embedding, not a production threaded Runtime launcher.
It does not qualify reservation accounting, aggregate backing lifetime, Runtime two-step kill,
all growth-time cancellation races, or iOS. Playwright WebKit is not actual Safari evidence.

### Run the local TCP relay matrix

The network runner first runs the unchanged no-relay loopback cases, then the relay cases.
The relay fixture binds only loopback and owns its real TCP echo and SSLRequest targets.
It checks a worker's Bun-shaped `NetHost` calls and the shipped Preview 1 worker with page-owned
`createPreview1Network` bindings. The SSLRequest exchange is transport coverage, not a Postgres query.

```sh
NETWORK_SCRATCH_ROOT=/absolute/scratch/root bun packages/waffle/tests/network-browser-runner.ts chromium firefox webkit
```

[Run the complete network command](network-browser-runner.md) describes owned phase evidence, interruption, the native entry, and its explicit per-target carrier policy.

For just the relay cases, run `packages/waffle/tests/network-relay-browser-runner.ts` with the same engines.
Use a scratch root of at most 39 bytes, so each runner's browser TMPDIR fits.
The fixture uses the same native release binary on all engines. Set `WAFFLE_RELAY_SERVER_BIN` to a
prepared binary, or let the test runner build one with the relay package's `server:build` producer.
Chromium and Firefox enable WebTransport. WebKit and iOS Safari use the WebSocket listener.


The report includes the engine version and actual carrier. Chromium and Firefox exercise the
complete WebTransport probe with fragmented open headers, forced WebSocket, and real invalid-certificate
fallback. A failure stays blocking. Playwright WebKit proves only WebSocket and is not Safari evidence.
Each case checks exact bytes, pending and terminal errors, half-close, helper and runtime disposal,
client closure, and zero remaining relay admissions and target sockets.

Safari runs the same WebSocket relay profile through the complete network command's native entry
on a separately qualified Darwin host:

```sh
NETWORK_SCRATCH_ROOT=/absolute/short/scratch IOS_UDID=<exact-simulator-uuid> \
  bun packages/waffle/tests/network-browser-runner.ts ios-safari --result /absolute/network.json
```

[The native entry](network-browser-runner.md#native-entry) lists its prerequisites and result files.
Desktop Safari and deployed remote UDP acceptance remain separate checks.

Reporter controls prepare their shared framework bootstrap once, then run Chromium and WebKit in separate serial commands. Each command keeps the existing ten-minute supervisor limit. An outer interruption fails the control even when an expected negative failure was already present.

### Qualify notification fairness under load

```sh
STORAGE_SCRATCH_ROOT=/absolute/scratch/root bun packages/waffle/tests/notification-fairness-browser-runner.ts chromium firefox webkit
```

This bounded command runs the shipped relay with real filesystem writes, process-pipe
traffic and network-ring records. It checks relay-local timer and control progress,
disposal during traffic, idle event-driven waits, queued and briefly empty writer queues,
and replacement-scope isolation. A blocked guest races each finite network wait with
completed unrelated filesystem writes while its wall clock jumps. Every wait must retain
the original monotonic deadline. Handshakes have ten-second hang caps; the whole command
has a two-minute supervisor. It runs once in the serial portion of the CI runtime job. Playwright WebKit is
engine coverage, not native Safari qualification.

The WebAssembly tool is its own Cargo workspace in `crates/`, separate from the program workspace at the root. From `crates/`, `cargo test` tests it, and `cargo build -p wafflify --target wasm32-unknown-unknown` builds its Wasm form. `cargo run -p wafflify-cli -- report <module.wasm> --json [--leaf <module.name>]` prints a module's fork admission and closure; with the default `wafflify.suspend` leaf it also runs the transform and prints its stats. `cargo run -p wafflify-cli -- transform <in.wasm> -o <out.wasm> --json` applies the fork transform and prints what it did; `--no-record-helpers` writes the record push and pop checks into each layout's save and restore helper instead of sharing them. `--split-copies-above <bytes>` sets the size, in emitted bytes, above which a rewind copy is split into a restore prologue and a resume body that takes the frame's locals as parameters; the default, 96,000, keeps the body a resumed frame runs in under JavaScriptCore's 100,000-byte optimizing-tier cutoff when the copy's excess is its entry restore. `--outline-above <bytes>`, default 96,000, sets the size above which a normal body or a resume body is cut into functions of its own: runs of items with nothing on the operand stack at either end, chosen inside nested constructs where needed, that take and return the frame's values and return a code for any branch out of the run. Each run's call passes and takes back every frame value, so when a frame has hundreds of values and those calls alone are over the limit, consecutive runs are grouped into one that holds their calls, as many times as needed. No run is cut from inside a `try_table` body, because an exception thrown out of an outlined function would reach the handler without the locals the run wrote. A restore prologue over it moves its restores into restore functions. `--compact-captures-up-to <bytes>`, default 500 (V8's `--wasm-inlining-max-size`, the largest callee it inlines), gives a normal body the compact capture form when that body is at most that size and strictly smaller than the per-site form: every site saves the union of the sites' live sets by branching to one save epilogue at the end of the body, instead of carrying its own save call. The per-site captures push many small functions over V8's limit. `0` keeps the per-site form everywhere, and the JSON reports `compactFunctions`. The JSON reports `outlinedFunctions` and `normalOutlinedFunctions`, and per path `largestRewindBodyBytes`, `rewindBodiesOverCutoff`, `largestNormalBodyBytes` and `normalBodiesOverCutoff`, beside `inputBodiesOverCutoff`. `cutoffBreaches` counts the bodies over the 100,000-byte cutoff that should not be: any body on the rewind path, any outlined function, and any normal body whose input body was under the cutoff. A function with more than 1,000 values is exempt, since that is too many parameters for a function the pass outlines; its bodies over the cutoff are counted in `wideBodiesOverCutoff`. `transform` fails and writes nothing when `cutoffBreaches` is not zero; `--allow-over-cutoff` writes the module anyway, for measuring thresholds. The library reports the same stats without failing, so a program prepared at load time still loads and forks when a body stays over the cutoff, at the cost of that body running unoptimized in Safari. `cargo run -p wafflify-cli -- process <in.wasm> -o <out.wasm> --json` runs the fork transform when the module imports `wafflify.suspend`, then interrupt instrumentation; it takes the transform's flags and `--profile`, `--interval` and `--policy`. The transform's split, outline and compact limits hold for the bodies once instrumented: instrumentation's growth is local and fixed, a checkpoint after each `loop` header and at each body's entry, and function indices widened where the added imports carry them across a LEB128 width, so the transform sizes every candidate body as its bytes plus exactly what instrumentation adds to it. Calls of a function's outlined pieces, whose indices are written last, are sized at their widest, five bytes, which can only make a piece smaller. Compact bodies always meet their limit. Split and outlined bodies meet theirs unless the outliner can't cut the body, such as one whose code sits inside a `try_table`; the JSON's `functionsOverTarget` counts the functions with such a body, and the cutoff gate below still applies to every body. It measures the instrumented module: it fails and writes nothing when the transform breaks the cutoff rules or when instrumentation's checkpoints push a body that was under the cutoff over it, and `--allow-over-cutoff` writes the module anyway. Its JSON reports `largestBodyBytes` and `cutoffBreaches` for the output. `cargo run -p wafflify-cli -- abi --json` prints the fork continuation ABI constants. The round-trip tests drive the generated runtime through hand-instrumented programs, capturing and rewinding on the same Wasmtime instance and on a fresh one. `WAFFLIFY_FUZZ_CASES` and `WAFFLIFY_FUZZ_SEED` size and seed the fuzz sweep of generated programs, which compares each transformed module with its input under Wasmtime.

The libc suite builds guest binaries with a pinned wasi-sdk and runs them under Wasmtime. See [Guest libc](wasi-libc.md) for its requirements. `bun run test:libc` runs it.

## Where things live

| Path                         | Holds                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `packages/waffle/core/`      | WASI adapter, descriptors, open-file state, memory helpers.                                |
| `packages/waffle/vfs/`       | The VFS kernel, its drivers (tmpfs, diskfs, procfs, devfs), guest lanes and kernel Worker. |
| `packages/waffle/proc/`      | Process ABI, supervisor, jobs, signals, pipes, worker transports.                          |
| `packages/waffle/browser/`   | `SharedFilesystem`, process broker, worker bootstrap. `browser/net/` has the network code. |
| `packages/waffle/interrupt/` | The WebAssembly rewriter that inserts interruption checkpoints.                            |
| `packages/waffle/runtime.ts` | `createRuntime()`: page ownership, startup, process activation and disposal. |
| `packages/waffle/runtime/` | The facade's parts: borrowed capability views, program definitions, the lazy network owner. |
| `packages/waffle/tests/`     | Unit tests, browser runners and fixtures.                                                  |
| `packages/waffle/testing/`   | The published `./testing/*` helpers and the files they need. `tests/` is never published.  |
| `packages/waffle/tooling/`   | Size gate, quality probes, benchmark and storage tooling.                                  |
| `crates/wafflify/`           | The Rust WebAssembly tool ([ADR 009](adr/009-rust-for-wasm-tooling.md)): fork admission, closure analysis, the fork transform and interrupt instrumentation, which a differential test holds byte-identical to the TypeScript rewriter in `packages/waffle/interrupt/`. `crates/wafflify-cli/` is its native driver; `wafflify process` runs the whole pipeline and `--receipt` writes a [prepared program's](host-abi.md#prepared-programs) receipt. |
| `site/`                      | The landing page. It has its own `package.json` and [README](../site/README.md).           |
| `docs/`                      | These docs. [The index](README.md) maps them by kind.                                      |
| `.internal/`                 | Working notes. Not user documentation.                                                     |

## Change the docs

Run `bun run format:check` and `bun run test:ci` after a docs change. Public pages live in `docs/` and never link into `.internal/` or `plans/`. Several source files point at a doc path, so check with `grep -rn "docs/" --include='*.ts' .` before you move or rename a page.

## Changesets

A pull request that changes a file `@waffle-os/runtime` or `@waffle-os/relay` publishes must add a
changeset. Run `bunx changeset`, pick each changed package, choose `patch`, and describe the change
for its users. The Version Packages pull request turns those files into the changelogs.

If the change releases nothing a user could notice, run `bunx changeset --empty` instead. It adds a
changeset holding only `---` and `---`, which releases nothing and records that the pull request
chose not to.

CI enforces this in the Core job with `tools/ci-changeset-check.ts`. It packs both packages at the
pull request's merge base and head with `bun pm pack --dry-run`, the packer the release uses, so
each package's `files` field, `.npmignore` and Bun's always-included files decide what counts as
published. Tests, fixtures, `crates/`, `scripts/` and docs outside a package never count, and
neither does `tools/`, except the program tools the runtime's prepare step copies into its
published `tooling/program/` (`programToolSources` in
`packages/waffle/tooling/program-tools-package.ts`). A change to one of those counts as a change to
the runtime. A `package.json` edit that only changes `version` passes, so the Version Packages pull
request passes. Run the check locally with `bun tools/ci-changeset-check.ts origin/main HEAD`.

The check reads tracked files, not build output. The relay's `scripts/build.ts` produces its
published `dist/` but is not published itself, so a change to that build script alone is not
caught; add the changeset by hand.

## Release the runtime

Cut a release from a clean checkout when you are ready to publish. Changesets versions
`@waffle-os/runtime` and `@waffle-os/relay` together and updates the lockfile and changelogs.

```sh
git fetch origin main
git switch -c "release/runtime-$(date -u +%Y%m%d-%H%M%S)" origin/main
bun install --frozen-lockfile --ignore-scripts
bun run release:version
git add -A
git diff --cached --stat
git commit -m "Version Packages"
git push -u origin HEAD
gh pr create --base main --title "Version Packages"
```

Merge the PR after **Complete CI gate** passes. Other PRs can merge while the release PR runs
CI. Changesets added to `main` after the cut stay available for the next release.

The Release workflow waits for push CI to pass on the versioned commit on `main`. It packs that
commit, checks the retained archives, and publishes them to npm with provenance. Changesets pushes
the package tags after npm readback confirms the archive digests and `gitHead`.

If infrastructure interrupts CI, rerun the push CI for the versioned commit. Once it passes,
rerun the failed Release workflow for that same commit. If publication is interrupted after CI
passes, rerun the failed Release job. If CI finds a code defect, fix it and cut a new patch release.

From a clean checkout, pack and verify candidate archives without publishing.

```sh
bun scripts/publish-runtime.ts --pack-dir "$OUTPUT"
bun scripts/publish-runtime.ts --verify-dir "$OUTPUT"
```

The output contains `runtime/runtime-<version>.tgz`, `relay/relay-<version>.tgz`, and
`runtime-release.json`. The receipt records the archive digests and the digest of each packed
`package.json`, including its `gitHead` stamp. The runtime archive includes prepared Node
modules, source and browser worker entries, network assets, and licenses.
