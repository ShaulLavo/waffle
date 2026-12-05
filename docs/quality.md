# Quality gates

Install both packages, prepare the generated Node modules, then run the blocking command:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run prepare
bun run quality
```

The package CI job runs this command on every pull request and push. CI also runs
unit tests, libc checks, the three-engine storage and process browser matrices, and
the site build. The core job summary lists runtime artifact byte changes against the
pull request merge base.

## Coverage

- `lint` runs pinned Oxlint correctness rules, unused bindings/parameters, strict
  equality, constant bindings, duplicate imports and import cycles across authored
  JS/TS, including tests, workers, tooling and site scripts. Warnings and stale
  suppression comments fail the command. Unqualified browser-global `name` references
  are forbidden so a misspelled local parameter cannot silently read a worker/window name.
- `check:owners` checks [the owners map](architecture/owners.md) against production imports,
  each resolved to a file, so path spellings, re-exports, namespace and side-effect imports and
  literal dynamic `import()` (with its literal decoded) and inline `import("…").Type` all count. Owner paths must exist; owner modules may be imported
  only by their allowed callers; a retired import may be loaded only where an exemption names
  that importer, entry and name, and every exemption must still match a load. Known violations
  and exemptions may only shrink against the pull request merge base. A base commit without the map
  is the bootstrap; a missing base ref or a base map that fails to read or parse fails the check. A declaration outside the
  owner that matches a concept's state pattern is printed as advisory and never fails.
- `format:check` runs pinned Oxfmt across owned supported formats, including Astro.
  `bun run format` applies the same configuration.
- `check:source` rejects tracked and untracked `.js`, `.mjs` and `.cjs` files across
  the repository. Only exact paths declared as generated output or deliberate
  JavaScript test inputs can pass. The current tree needs no exceptions, and ignored
  build output remains exempt.
- `check` and `check:nodenext` retain the strict bundler and NodeNext configurations.
  `check:tooling` adds all test/worker fixtures, build/prepare scripts and tooling.
  Deliberate JavaScript test inputs can still opt into checking with `@ts-check`.
  Generated `dist` JavaScript can be imported by Node fixtures without checking
  generated code a second time. No additional `any` or type-ignore directives were added.
- The site's own `astro check` uses its separate TypeScript version and dependencies.
  It checks Astro templates, first-party scripts and authored site tooling. Root
  Knip treats `site` as a separate workspace, including its dependencies and Astro
  entry discovery. Root lint/format/duplicate checks also include owned site code.
- `unused` runs pinned Knip. Actual package export conditions define external API
  files; only their export/type findings are exempt. Internal files, CLI scripts
  and test entries retain `includeEntryExports: true`. Exact worker/HTML entrypoints
  supplement package-script and framework discovery. `@browserEntry` marks functions
  invoked by generated pages; `@compileFixture` marks deliberately exported compiler
  probes.

Generated dependency/build directories are excluded. Lockfiles, licenses, benchmark
captures, upstream patches, READMEs and agent instructions are not formatter inputs.

Default depth is three and modified cyclomatic complexity is thirty. Explicit
file-specific ceilings retain measured existing depths of four/five and complexity
of 31–72 for legacy dispatchers, storage transactions and browser runners. They
remain blocking rules, not disabled checks. New files use the defaults; new quality
tooling has depth three, complexity fifteen and no explicit `any`. The import
scanner, cached-read loop, missing-parent validation, root retirement and storage
runner were flattened rather than increasing their measured ceilings. A broader
runtime decomposition is not part of installing these gates.

## Duplicate baseline

Pinned jscpd 5.4.1 scans owned TS/JS, Astro, shell and C sources with at least 100
tokens and ten lines. Token matching uses `mild` mode. Structural function matching
is also enabled at similarity `0.8`, with the CLI's default minimum of twenty syntax
tree nodes. jscpd excludes test files from structural matching, but token matching
still covers tests and fixtures. There is no Rust source in this repository.

The committed baseline uses clone fingerprints with multiplicities. Every new
fingerprint, or additional occurrence of an existing one, fails. There is no allowed
percentage drift, and an unexpectedly empty scan fails too. The command never
updates the baseline automatically.

The formatted adoption baseline contains 25 clones: 22 token matches in test setup,
scenario assertions and standalone browser-worker fixtures, plus these three
structural matches in production code:

| Pair                                   | Why retained                                                                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IndexedDB/OPFS `persist`               | The two backends own different transaction/handle lifetimes. Their caller-owned batch snapshot is now one shared helper; their short queue/error wrappers remain local.    |
| Shared filesystem `lock`/`globalLock`  | Per-file and allocator locks use different cells and the global lock has a service-owned bypass. Their admitted-section and revocation invariants remain visible together. |
| Supervisor job/start wake registration | Registration validates different authority and uses different listener maps. The callbacks deliberately use the same atomic wake protocol.                                 |

The first two pairs were in the filesystem implementation that the VFS kernel replaced, and
left with it.

The thread Runtime integration removed 12 fingerprints that no longer matched any
clone and retained three new test-only pairs. The C thread Runtime browser, fault and
Safari runners mirror the Rust thread proof setup, but validate a different guest ABI,
artifact and receipt, so they keep their own assertions rather than sharing a flagged
helper. The baseline now holds 16 entries.

At adoption the scan found 461 duplicate lines, about 0.70%, and 3,198 duplicate
tokens, about 0.61%. These figures describe the measured baseline, not a budget.
Repeated import-scanner loops and persistence batch-copy implementations were
removed before adoption. Existing test repetition stays visible in reports instead
of excluding test directories or merging independent scenario lifetimes.

Inspect the current report with `bun run duplicates`. If an intentional refactor
changes clone identities, inspect both sides of every reported pair before running
`bun run duplicates --update-baseline`. Review the resulting baseline change in the
same PR. Do not increase thresholds or refresh a baseline simply to clear CI.

## Gate regression probes

`tooling/quality-probes.ts` creates fresh synthetic files and verifies actual gate
failures for lint, handwritten JavaScript, accidental browser-global `name` references,
formatting, strict TypeScript, checked JavaScript test inputs, site types, unused files,
unused exports in test entries, exact clones, structural clones and empty duplicate scans,
and for the owners check: a retired import through another path spelling, a literal dynamic
import, an escaped dynamic import literal, an inline import type and a nested `runtime.ts`; an owner
import through an inline import type; a missing comparison base ref, an unparseable base map and a
known violation added against the Git comparison base; a second retired name from an importer with an exemption for
one; an exemption or a known violation added in the same change as its import; a disallowed
owner import; a missing owner path; a stale exemption; and a fixed known violation. An existing
exemption, an already recorded violation, an advisory state name and a comparison base commit
without the map must pass. The comparison-base probes build their commits in a disposable Git
repository with a fixed identity, so they need no history, depth or Git identity from the checkout. It checks diagnostic evidence as well as exit status, so a
missing tool or an unrelated failure cannot satisfy a probe. Child timeouts and
interrupt signals reach cleanup. Each command owns a process group, and cleanup
retires descendants even after their command leader exits. `finally` removes every
synthetic file. Run it alone with `bun tooling/quality-probes.ts`; do not run it
alongside other checks in the same worktree because its failing sources are intentional.
