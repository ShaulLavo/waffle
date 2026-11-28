# Releasing program families

Waffle publishes `@waffle-os/runtime` and its `@waffle-os/*` program families on npm. Each family package declares `"@waffle-os/runtime": "*"` in `peerDependencies`, omits `@waffle-os/runtime` from `dependencies` and `optionalDependencies`, and carries an exact integer `waffleHostInterface`.

## Build the closure

Prepare each family with its own `prepare:package` route first, as in
[program-package-builds.md](program-package-builds.md). Then run the release command from a clean
checkout.

```sh
bun scripts/program-release.ts --tag "$PROGRAM_TAG" --out "$OUTPUT" \
  --runtime-url "https://registry.npmjs.org/@waffle-os/runtime/-/runtime-${RUNTIME_VERSION}.tgz" \
  --runtime-sha256 "$RUNTIME_SHA256" --families base
```

`--list --families base,git` prints the dependency-ordered package directories to prepare.

The script derives program family asset URLs under
`https://github.com/<repository>/releases/download/<tag>/`. The default repository is
`ShaulLavo/waffle`. For a published runtime, `--runtime-url` must be the canonical npm tarball URL
for an exact `major.minor.patch` version. The script fetches that tarball or reads
`--runtime-tarball`, checks the archive bytes against `--runtime-sha256`, and verifies the package
name, version, and host-interface metadata.

When the program tag exists, it must name the exact packed, clean commit, and the manifest sets
`tagState` to `tagged`. When the tag is absent, the manifest sets `tagState` to
`untagged-candidate`, and `--require-tag` refuses the run.

The command:

1. Orders the requested families and their workspace dependencies, dependencies first.
2. Copies each package into disposable staging, sets the release version, and rewrites every
   family-to-family workspace edge to its immutable asset URL. It keeps the Waffle peer as `*`,
   records the exact host-interface integer, and rejects a Waffle dependency or optional
   dependency. `scripts` and `devDependencies` are dropped. The source checkout is never
   modified, and uncommitted changes under the released packages refuse the release.
3. Admits prepared guests, notices and payloads with the shared `tools/program-package.ts`, packs
   once with `bun pm pack`, and reads every required asset back from the tarball.
4. Rejects any edge outside the closure, `workspace:` or local-path spec, and `0.0.0` pin, and
   checks that every export, packed relative import, static asset URL and root license exists.
   Bare runtime imports must be declared peers or dependencies.
5. Packs a twin pointing at a local HTTP server, proves it equals the release tarballs except for
   those URLs, and runs a real `bun install` of the whole closure with the npm registry
   unreachable (`--registry` admits declared third-party pins, which Git needs). It imports
   every export only after checking matching host-interface integers, one physical runtime,
   and one runtime lock entry. Every exported program descriptor's guest must be the admitted artifact, and
   every admitted `.wasm` must be reached, by a descriptor or by a literal
   `new URL(path, import.meta.url)` in exported code. The manifest records which, per package
   (`guests`). Python's interpreter is a static reference; its qualified-artifact route is not
   exercised by these checks. Pure JavaScript packages (base, Git) admit no guests.
   `--acceptance FILE` also bundles and runs a consumer program against the installed closure.
   `--workload-browser ENGINE` records the [packed Coreutils browser profile](program-workload-profile.md)
   in the same acceptance field when the closure contains Coreutils.
   Every fetch and child command has a deadline (`--timeout-ms`, default ten minutes). Each child
   runs in its own process group. SIGINT or SIGTERM, or a deadline, retires the whole group before
   staging is removed. A group that will not exit leaves its staging in place and is reported.
6. Evaluates the artifact-level SPDX license closure for every family (`tools/program-spdx.ts` and
   `tools/program-license-closure.ts`). Discovery covers root workspace Cargo crates, standalone
   Cargo workspaces such as `packages/sed`, bundled npm inputs from `.build/*-inputs.json`, and
   transitive `dependencies` in `node_modules`, failing closed when a lockfile or dependency
   manifest is missing. `@waffle-os/base` and its entire transitive closure enforce a strict
   permissive allowlist. Dual-licensed crates such as `Apache-2.0 OR GPL-2.0-only` select a
   permitted permissive branch deterministically. Copyleft families such as `diffutils` fail closed
   unless explicitly named with `--allow-copyleft`, and copyleft opt-in is always refused inside
   `@waffle-os/base`'s transitive closure. Every required license and notice text must exist inside
   the packed package.
7. Builds a deterministic, content-addressed corresponding-source tarball
   (`<slug>-source-<sha256>.tar.gz`) for every package (`tools/program-source-archive.ts`) from
   tracked sources at the exact commit, root Cargo workspace members and `[patch]` targets whenever
   a family belongs to the root workspace, prepared producer lockfiles (such as
   `prepared/packages/ripgrep/.sources/ripgrep/Cargo.lock`) and sealed prepared local source
   directories (such as `prepared/packages/coreutils/.sources/checksums.tar.gz`), local patches,
   shared build and locale tools (`tools/program-locales/**`, `tools/program-*.ts`,
   `build-wasi-libc.sh`), toolchain identities, locked dependency files, `cargo vendor`-normalized
   external Cargo crate tarballs, bundled and transitive npm dependency tarballs, pinned external
   upstream source archives or file sets declared by `sources.lock.json`, `build-recipe.json`, or
   `provenance/*.source.json`, linked license texts, and bound produced artifact hashes. Readback
   verification checks every file digest, opens every nested dependency and prepared `.tar.gz` to
   bind its package identity, seal, and checksums, binds prepared `Cargo.lock` files against pinned
   upstream archives, enforces workspace-member and pinned upstream payload completeness (refusing
   manifest-only archives even with recomputed hashes), and checks tracked git-tree contents when a
   repo root is available before writing the manifest.
8. Writes the package tarballs, corresponding-source tarballs, `program-release.json` using schema
   `waffle-program-release/3`, `SHA256SUMS`, and `SOURCE-SHA256SUMS` into `OUT/assets`.

The `Program family release` workflow runs the same build, pack, license-closure, and source-archive
steps in its `release` job on an existing `programs-v<version>` tag on `main`. It always uploads
`.build/program-release/assets` as the `program-release-<tag>-<attempt>` workflow artifact, using
`github.run_attempt` as the suffix. That artifact holds the staged tarballs, corresponding-source
tarballs, `SHA256SUMS`, `SOURCE-SHA256SUMS`, and staged `waffle-program-release/3` manifest, and
the `release` job exports its artifact ID and qualified commit as outputs.

When `publish` is `true`, a separate `publish` job starts after `release`. Rerunning a failed
`publish` job downloads the exact qualified archives by artifact ID without rebuilding any family.

1. **Publisher check and source-first GitHub release.** Before building, the `release` job checks
   that `scripts/publish-programs-npm.ts`, `tools/program-spdx.ts`, `tools/program-license-closure.ts`,
   and `tools/program-source-archive.ts` on the tag match the workflow revision. In `publish`, the
   job checks out the qualified commit, confirms `$RELEASE_TAG` still points to it, and downloads
   `.build/program-release/assets` by artifact ID. Before any npm operation, it publishes all
   corresponding-source tarballs and `SOURCE-SHA256SUMS` to a public (`draft=false`) GitHub release
   for `$RELEASE_TAG`. GitHub may expose this source-first release while npm promotion is pending.
   On retries, the job rejects duplicate releases, unexpected asset names, or any already-uploaded
   source asset whose SHA-256 differs from the staged file. It deletes only verified zero-byte
   `starter` placeholders before re-uploading missing files, publishes any interrupted draft so the
   source assets are consumer-readable, and downloads an existing uploaded `program-release.json`
   (or records its body digest marker) for the npm preflight.
2. **Repack, license verification, and receipt preflight.** `scripts/publish-programs-npm.ts` refuses
   pre-gate manifests (anything other than `waffle-program-release/3` with `licenseGate.verified`).
   It checks staged tarballs, staged corresponding-source archives, and `SOURCE-SHA256SUMS`, rewrites
   closure edges to exact versions, writes `license` and `waffleCorrespondingSource` into each npm
   `package.json`, and repacks with `npm pack --ignore-scripts`. It extracts every repacked npm
   tarball and verifies all admitted artifacts and required license texts against the receipt. When
   `--existing-receipt` or `--existing-receipt-sha256` is set, it verifies exact byte or SHA-256
   equality before contacting npm.
3. **Durable source readback before the first npm publish.** On every attempt, including retries,
   `scripts/publish-programs-npm.ts` performs unauthenticated consumer HTTP GET readback of
   `SOURCE-SHA256SUMS` and every corresponding-source tarball from the GitHub release URLs, verifies
   exact sizes, SHA-256 digests, `source-manifest.json` hashes, and artifact bindings, and aborts
   before any `npm publish` if any asset is missing or altered. `--source-readback-base` is allowed
   only with `--dry-run` for local offline fixtures.
4. **Registry preflight, npm publish, and receipt attachment.** After durable source readback passes,
   the script checks every package's canonical npm tarball URL, skips identical already-published
   archives, fails on any mismatch, publishes only pending packages with `--provenance --access public`,
   and writes `.build/program-release/program-release.json`. The workflow then attaches
   `program-release.json` to the source-first GitHub release while keeping all corresponding-source
   tarballs and `SOURCE-SHA256SUMS` available beside it.

The `program-release.json` on the GitHub release is an install-verification manifest for npm consumers. Its `assetBase` is `https://registry.npmjs.org`, and its package records identify the exact npm tarballs, SHA-256 digests, inter-family version pins, and admitted guest and notice artifacts installed from the registry.

`.github/workflows/program-release.yml` accepts `base,git,python` in `families`. Pass an npm registry URL in `registry` when `families` includes `git`, because Git needs its declared third-party pins. When `families` includes `python`, the workflow runs `packages/python/scripts/build-python.ts` to build and qualify native and WASI CPython, hashes the resulting `python-build.json`, and stages `@waffle-os/python` through `packages/python`'s `prepare:package --receipt-sha256` route. You can still stage `@waffle-os/python` locally from an externally qualified producer artifact through that same route.

In hosted qualification, the workflow sets `WAFFLE_NAMED_PROGRAMS_DIR` during `prepare:package` for every non-Python package in the selected closure, then passes that directory to `scripts/program-release.ts` with `--named-programs-dir`. The script requires the exact `<program>-named.wasm` file set for the selected non-Python Wasm guests and rejects missing or extra files. For each named binary, it verifies that the byte identity matches the optimizer output in `<program>-program.json` and that stripping Wasm names reproduces the staged `.wasm` guest bytes. The workflow uploads `program-named-<tag>-<attempt>` with `if-no-files-found: error` only when that verified set is nonempty. If the selected closure has no non-Python Wasm guests, it skips the upload. That artifact holds only those named binaries, separate from the staged rebind inputs in `program-release-<tag>-<attempt>` and the npm receipt on the GitHub release.

## Final program bytes

Family build routes preserve their original named compiler outputs and producer proofs.
The [program optimizer](program-optimization.md) transforms private snapshots, then
runs the original patched-libc or direct-Rust verifier on actual optimized code.
Only afterward does staging strip names and emit final bytes with a strict
`<program>-program.json` derivation. Package admission checks that two-step chain,
pinned optimizer policy, transformation sources and actual final hash/size. Release
and archive hashes identify those final bytes. Base has no binary and Git builds
already-minified JavaScript.

Python retains its original producer receipt and payload byte-for-byte. Its separate
`python-program.json` binds the producer receipt and original interpreter identity to
the optimization, name stripping and final interpreter. It does not claim a new
producer or retroactively apply new C compiler flags to an accepted archive.

## Peer rebind

`scripts/program-rebind.ts` rebinds an existing program closure to a newer `@waffle-os/runtime` without rebuilding any guests. It rewrites only `package.json` and proves every other file in every tarball stays byte-identical.

Rebind requires the staged GitHub-format qualification manifest with `assetBase` set to `https://github.com/<owner>/<name>/releases/download/<from-tag>`, along with its matching `SHA256SUMS` and staged tarballs. Do not pass the npm install-verification receipt from the GitHub release, whose `assetBase` is `https://registry.npmjs.org`.

For releases built by `.github/workflows/program-release.yml`, those staged GitHub-format assets live in the `program-release-<from-tag>-<attempt>` GitHub Actions workflow artifact uploaded from `.build/program-release/assets`. Download and extract that artifact, or use a local `<out>/assets` directory from `scripts/program-release.ts`, and pass it with `--from-assets DIR`. The flag accepts either the `assets` directory itself or a parent directory containing `assets/`. For older releases whose GitHub release still hosts the GitHub-format tarballs and manifest directly, you can omit `--from-assets` and let `scripts/program-rebind.ts` download them from the tag's GitHub release URL.

```sh
bun scripts/program-rebind.ts \
  --from-tag programs-v0.0.13 \
  --from-manifest-sha256 <source-manifest-sha256> \
  --from-assets /work/tmp/programs-v0.0.13 \
  --tag "$NEW_PROGRAM_TAG" --out "$OUTPUT" \
  --runtime-url "https://registry.npmjs.org/@waffle-os/runtime/-/runtime-${RUNTIME_VERSION}.tgz" \
  --runtime-sha256 "$RUNTIME_SHA256" \
  --runtime-tarball "$RUNTIME_ARCHIVE" --host-interface "$HOST_INTERFACE" \
  --runtime-source-commit "$RUNTIME_SOURCE_COMMIT" \
  --historical-root /work/worktrees/waffle/checker-3050f69 \
  --acceptance "$PWD/tools/family-packed-app.ts"
```

The tool admits the original tarballs with the checker from their source commit, proves identity
repacking, and rewrites only `package.json`. Guest binaries, notices, descriptors, receipts,
source trees and artifact bytes remain unchanged. The runtime tarball is read from the local file
when supplied, so a private draft asset can be qualified without an unauthenticated fetch.

Rebind output uses `program-release.json` schema `waffle-program-release/3`, with
`operation: "peer-rebind"`. Every rebind verifies the original corresponding-source archives, SPDX
license closure, required license texts, and unchanged Wasm artifacts before writing
`program-release.json`. Pre-gate history (`waffle-program-release/1` and `waffle-program-release/2`)
fails closed unless `--source-proof DIR` supplies an equivalent verified `source-proof.json`,
`SOURCE-SHA256SUMS`, and content-addressed corresponding-source tarballs bound to the exact source
manifest hash, commit, trees, and artifact hashes. Rebind copies the verified content-addressed
source tarballs and `SOURCE-SHA256SUMS` into `OUT/assets` and never emits a publishable receipt for
an unverifiable rebind. Migration from schema 1 also requires an explicit `--host-interface` and a
matching-runtime `--acceptance` script from `--root`. The target runtime archive must carry that
same valid integer. Schema 2 and schema 3 sources also require equality with their existing runtime
and family metadata. Each rebound package receives that exact integer, a wildcard Waffle peer, and
no Waffle runtime dependency.
The `rebind` block records the original manifest, historical checker, tool commit, and acceptance
program. Acceptance records its own source commit, root-relative script path, SHA-256, and a
sorted `sources` list of every bundled source path and SHA-256. Each source must be a tracked
regular file identical to that commit and inside `--root`, including imported helpers and JSON
fixtures. The bundler consumes those checked bytes. Only installed closure packages and runtime
built-ins remain external. Modified, untracked, or out-of-root imports refuse acceptance.
Direct `import()` and `require()` calls must use literal module paths, so unresolved module loads
are refused before execution. Source binding identifies module inputs, not arbitrary application I/O.
The executing tool checkout supplies `toolCommit` and `toolDirty` independently of `--root`.
This source list extends the existing acceptance receipt because the entry hash alone does not
identify the imported assertions. The historical checker and package source identities stay bound
to the original release commit. Each package records its metadata changes. Normal releases use `operation: "release"` in the
same schema. Current-main admission is not used for historical receipts that the current checker
correctly refuses.

A local runtime archive defaults to provisional candidate metadata. `--runtime-source-commit`
records its supplied source identity. After the runtime publisher verifies the public bytes,
`--runtime-published` marks that same input as published. The program tarballs do not embed the
runtime checksum, so changing the runtime archive or its publication state leaves their hashes
unchanged. Do not publish a manifest that promises a provisional runtime checksum.

## Qualify a local runtime candidate

To qualify unpublished interface-bearing bytes without promising a public runtime release, pass
`--runtime-tarball "$RUNTIME_ARCHIVE"`, its exact SHA-256, its absolute `file:` URL as
`--runtime-url`, and `--runtime-candidate-source-commit "$SOURCE_COMMIT"`. Normal release and
rebind commands accept this explicit candidate mode. The runtime package version stays unchanged.
The output records `runtime.input.kind: "local-candidate"` and the supplied source commit.
A candidate cannot use a public release URL or be marked published. This creates no tag or release
and does not modify an existing runtime archive. Published runtime inputs require their canonical
versioned npm tarball URL and exact archive hash.
