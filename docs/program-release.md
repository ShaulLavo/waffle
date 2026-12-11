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
`ShaulLavo/waffle`. `--asset-origin URL` instead places them under `<URL>/<tag>/`, for example
`https://packages.waffleos.dev/v1/program-releases`. The origin must be a plain HTTPS prefix. The
release then packs every family-to-family edge and corresponding-source URL against that origin.
The npm and GitHub release publisher accepts only GitHub-origin releases, so the workflow's
`asset_origin` input skips npm packing and cannot be combined with `publish`. The release tag must
name a commit whose `scripts/program-release.ts` supports `--asset-origin`. For a published runtime, `--runtime-url` must be the canonical npm tarball URL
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
   with `bun pm pack`, and reads every required asset back from the tarball.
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
   external Cargo crate tarballs, bundled and transitive npm dependency tarballs (of a bundled
   package, only its `package.json` files, licence files and the files its bundles read), pinned
   external upstream source archives or file sets declared by `sources.lock.json`,
   `build-recipe.json`, or `provenance/*.source.json`, linked license texts, the extra licence texts
   a package's `source-licenses.json` lists under `licenses/source/`, and bound produced artifact
   hashes. Readback verification checks every file digest, opens every nested dependency and
   prepared `.tar.gz` to bind its package identity, seal, and checksums, binds prepared `Cargo.lock`
   files against pinned upstream archives, enforces workspace-member and pinned upstream payload
   completeness (refusing manifest-only archives even with recomputed hashes), checks each
   `licenses/source/` text against its pin in the archived `source-licenses.json`, refuses an
   archived npm script whose comments name a licence that has no text in the archive, and checks
   tracked git-tree contents when a repo root is available before writing the manifest. `oxc-parser`
   reads the comments of `.js`, `.jsx`, `.ts` and `.tsx` files and their `.c`/`.m` variants, parsing
   `.cjs` and `.cts` as CommonJS and the rest as modules, so a classic script's HTML-like `<!--`
   comments are not read; a script that does not parse is refused. A package can pin a template that
   only parses once filled, such as CPython's
   `Lib/profiling/sampling/_flamegraph_assets/flamegraph.js`, in the `scriptTemplates` list of its
   `package-artifacts.json` as `{ "path", "sha256", "substitutions" }`: the packed path, the SHA-256
   of its reviewed bytes, and each `{{NAME}}` placeholder with the replacement `null`. The gate
   refuses a pinned file whose bytes differ, a placeholder the file lacks or that sits inside a
   comment, and a pin for a file the package does not ship. It fills the placeholders and reads the
   comments through the same parse as any other script, so a filled template that still does not
   parse is refused. Pin a template only when each placeholder stands for a single expression, as
   CPython's does in `const EMBEDDED_DATA = {{FLAMEGRAPH_DATA}};`. The `null` fill then parses the
   code around it the way the real value does. A value that is not an expression breaks this: `{}`
   at the start of a statement is a block, so a `/` after it starts a regular expression in the
   real file but is a division after `null`, and the gate would read different comments. A comment
   names a licence with an `SPDX-License-Identifier:` line, which must hold an SPDX expression, or
   with an `@license` tag whose value is one. `spdx-expression-parse` recognises the expression
   against the full SPDX licence list, and the release policy then decides whether each licence is
   allowed.
8. Writes the package tarballs, corresponding-source tarballs, `program-release.json` using schema
   `waffle-program-release/3`, `SHA256SUMS`, and `SOURCE-SHA256SUMS` into `OUT/assets`.

### Publish to packages.waffleos.dev

The static registry serves releases packed with
`--asset-origin https://packages.waffleos.dev/v1/program-releases` from one R2 Standard bucket
behind that custom domain. `scripts/program-registry.ts` is the single deployment contract: bucket,
hostname, object media types and Cache-Control, bucket CORS, and the zone Cache and Response Header
Transform rules.

```sh
CLOUDFLARE_API_TOKEN=... bun scripts/program-registry-hosting.ts check   # or apply
bun scripts/publish-program-registry.ts "$OUTPUT/assets" --dry-run
R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
  bun scripts/publish-program-registry.ts "$OUTPUT/assets"
CLOUDFLARE_API_TOKEN=... R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
  bun scripts/program-registry-fixture.ts "$PROGRAM_TAG" --catalog-sha256 "$CATALOG_SHA256" \
  --probe-publish --consumer chromium
```

`apply` edits only the zone rules whose `ref` starts with `waffle_registry_`, using the per-rule
API, so other sites' rules in the same phase are never rewritten. `check` also requires the
registry rules to be the last rules of each phase, because a later matching rule would override
them. `apply` adds a script-less Worker route for the hostname, so a wildcard Worker route on the
zone cannot answer for the bucket. After any CORS or rule change it purges the hostname, since
cached responses keep their old headers until purged. Release paths are cache-eligible whatever
their extension and keep the stored `public, max-age=31536000, immutable`. Errors are never stored
at the edge and carry `Cache-Control: no-store`. Every `/v1/` response gets exactly one
`Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`.

The publisher refuses:

- a release not packed for this origin
- an untagged or dirty release
- a runtime that is not a published npm release
- a catalog over 16 MiB
- any archive, source or checksum file that differs from the manifest

It uploads through R2's S3 API with `If-None-Match: *`. Re-sending identical bytes counts as a
retry, and different bytes at an existing key stop publication. Archives, sources and sums go
first, then `program-release.json`, then `catalog.json` as its exact byte copy. Each object is read
back from the origin API. The printed receipt's `catalogSha256` is the digest an application pins.

The fixture reads every object the way a browser does, with an `Origin` header: cold, with HEAD,
and warm until an edge `HIT`. Each read must have the exact bytes, media type, immutable policy and
one CORS/CORP header set. Archives must arrive without a `Content-Encoding`. JSON and text may be
compressed on the wire and are hashed after decoding. It also checks 304 and 404 headers (404s are
never stored) and cache bypass outside the release prefix.

The publisher also downloads the catalog's runtime from its npm URL and requires the recorded size and digest before the first upload. The consumer install uses a fresh Bun cache, and it runs only after the HTTP checks have read every archive URL directly (no redirect).

`--probe-publish` publishes a probe under a fresh `qualification-*` release id after reading its
404. It checks that the key is readable at once and that a different second upload is refused,
then deletes the probe and purges its URL. `--consumer ENGINE` installs every catalog family from
the registry with `bun install`. It requires each family and the runtime to resolve to their exact
catalog URLs, with no GitHub release asset. It then runs `probeRuntimeSupport()` and a CORS-mode
catalog read from a cross-origin-isolated page built from the installed runtime. Record the zone
plan, the `check` result, the browser version and the fixture report with the release.

### Retain and verify the npm archives

After `scripts/program-release.ts` succeeds, pack the qualified assets into a new or empty directory.

```sh
bun scripts/publish-programs-npm.ts "$OUTPUT/assets" --pack-dir "$NPM_OUTPUT"
bun scripts/publish-programs-npm.ts "$OUTPUT/assets" --verify-dir "$NPM_OUTPUT"
(cd "$NPM_OUTPUT" && sha256sum -c SHA256SUMS)
```

The pack step stamps the source commit as `gitHead`, pins dependencies within the closure to exact
versions, and adds the SPDX license and corresponding-source identity to each package manifest.
It runs `npm pack --ignore-scripts` and checks the resulting payload against the qualified archive.
The verify step checks those same files and receipts without packing them again.

`program-release-manifest.json` lists the npm tarball URLs, byte counts, SHA-256 digests, and
dependency pins. `SHA256SUMS` lists only the program tarballs, in the manifest's package order.
Pass a `--named-programs-dir` to the source qualification step to include the pre-strip symbol
proofs for every selected Wasm guest. Each proof binds the named optimizer output to the stripped
guest and records the byte offset of the name section and the original function indices.

### Publish from an annotated program tag

The `Program family release` workflow checks out an annotated `programs-v<version>` tag on
`main`. The versioned npm runtime tarball must carry that same commit as its `gitHead`. The
default closure includes base, Git, GitHub CLI, curl, and Python. The Python route builds and
qualifies CPython, then stages the package against the producer receipt's SHA-256 digest. Git is
GPL-2.0-only, so `allow_copyleft` defaults to `git`.

To qualify and publish all 15 in-repo packages under one tag, set `families` to
`base,git,gh,curl,python,awk,tar,diffutils,jq,procps` and set `allow_copyleft` to `git,diffutils`.
Use the same selection when retrying that tag.

Qualification uploads both the staged source closure and the verified npm closure. The optional
publish job downloads both artifacts by ID and verifies the retained npm archives. It makes
`SOURCE-SHA256SUMS` and every corresponding-source archive publicly readable on the tag's
GitHub release before uploading any package to npm. It reads those assets back and checks their
hashes and artifact bindings on each attempt.

The publisher sends the exact verified tarballs with npm provenance, checks the registry's
`gitHead` and tarball bytes, and skips versions that already match. The workflow attaches the
same tarballs, `program-release-manifest.json`, and `SHA256SUMS` to the tag's GitHub release.
Retries check the saved receipt digest and the bytes of existing GitHub assets.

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
The target runtime's package version must be newer than the source manifest's runtime version. A
published target at the same version is refused, because npm versions are immutable and that is
the runtime the closure already has. A [local runtime candidate](#qualify-a-local-runtime-candidate)
may keep the source runtime's version, since a candidate's package version stays unchanged until
its release.

Rebind requires the staged GitHub-format qualification manifest with `assetBase` set to `https://github.com/<owner>/<name>/releases/download/<from-tag>`, along with its matching `SHA256SUMS` and staged tarballs. Do not pass the npm install-verification receipt from the GitHub release, whose `assetBase` is `https://registry.npmjs.org`.

For releases built by `.github/workflows/program-release.yml`, those staged GitHub-format assets live in the `program-release-<from-tag>-<attempt>` GitHub Actions workflow artifact uploaded from `.build/program-release/assets`. Download and extract that artifact, or use a local `<out>/assets` directory from `scripts/program-release.ts`, and pass it with `--from-assets DIR`. The flag accepts either the `assets` directory itself or a parent directory containing `assets/`. For older releases whose GitHub release still hosts the GitHub-format tarballs and manifest directly, you can omit `--from-assets` and let `scripts/program-rebind.ts` download them from the tag's GitHub release URL.

```sh
bun scripts/program-rebind.ts \
  --from-tag programs-v0.0.13 \
  --from-manifest-sha256 <source-manifest-sha256> \
  --from-assets /absolute/path/programs-v0.0.13 \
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
