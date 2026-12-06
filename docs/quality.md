# Quality gates

Install both packages, prepare the generated Node modules, then run the blocking command:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run prepare:package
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
  owner that matches a concept's state pattern is printed as advisory and never fails. The check
  also matches each transport in the map's operation sets (VFS opcodes, owner control and page
  messages, and the `runtime_proc`, `runtime_fs` and `runtime_shm` import tables against
  [the host ABI's import index](host-abi.md#import-index)): every declared operation needs a
  handler, every handler a sender that the package exports can load, every sender a handler, and
  no import may have two handler tables. Its known findings may only shrink, and an operation set
  may not leave the map while its declaring file exists.
- `lint:structure` runs pinned unknot with its default rules and requires zero
  structural findings. Local `.unknot.allow` and `.unknot.json` files fail the
  command; do not introduce exemptions or weaker configurations.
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

Oxlint's default depth and nested-callback limits are three, and its modified
cyclomatic-complexity limit is thirty. The `tooling/quality*.ts` override uses depth
three, cyclomatic complexity fifteen and no explicit `any`. These remain blocking
rules alongside unknot's structural checks.

## Production reachability reports

Two non-blocking scripts report production reachability from resolved `package.json`
runtime exports and `new Worker(new URL(...))` / `new SharedWorker(new URL(...))` entries:

```sh
bun run --cwd packages/waffle report:unused:production
bun run --cwd packages/waffle report:reach [path-filter...] [--json]
```

- `report:unused:production` runs Knip in read-only production mode via
  `tooling/owners/knip-production.ts`, staging copied production files with a
  stripped manifest and entries derived dynamically from `tooling/owners/graph.ts`
  so shadowed conditions, `types` targets and excluded directories (`tests/`,
  `tooling/`, `scripts/`, `*.test.ts`) cannot pull production files into the
  graph. Only read-only reporting flags are forwarded, mutating flags such as
  `--fix` are rejected, and staged scratch is cleaned up on exit or signal. It
  lists production-only unused files, exports and types.
- `report:reach` uses `typescript-api` and `tooling/owners/graph.ts` to compute
  full-package production reachability from runtime exports and Worker entries,
  then reports unreachable production files and production declarations (top-level
  functions, classes, variables, types and class methods) referenced only from
  `tests/` or unreferenced anywhere. Pass one or more path filters such as `group/`
  or `vfs/kernel/` to filter the reported subset without changing liveness, or
  `--json` for machine-readable output.

Both commands are advisory discovery reports. Neither runs in `bun run quality`,
neither blocks CI, and neither authorizes deleting code without verifying runtime
callers, prepared Node exports, packed routes and downstream consumers.

## Cross-language complexity scorecard

Install the pinned analyzer once, or use a
[v1.9.1 prebuilt binary](https://github.com/moznion/cccc/releases/tag/v1.9.1):

```sh
cargo install cccc-cli --version 1.9.1 --locked
```

Put `cccc` on `PATH`, or set `CCCC` to its absolute executable path. The wrapper
requires version 1.9.1. Comparisons also need the root `bun install`, which provides
the TypeScript parser used to check member owners. From the repository root:

```sh
bun run codequality
bun run codequality:json
bun run codequality --base origin/main
bun run codequality --base origin/main --report-dir /tmp/waffle-codequality
```

The first command prints a Markdown scorecard with cognitive and cyclomatic
complexity, source-area/language/module breakdowns and the highest-scoring
functions. The JSON command retains the complete function report. The comparison
command resolves the merge base of `HEAD` and `origin/main`, then measures that
revision and the working tree with the same pinned analyzer and current
configuration. Fetch the base ref before comparing if it is unavailable locally.

Comparisons lead with **functions in changed files**, including committed, staged,
unstaged and untracked source changes. Every measured function in those files is
accounted for as a matched pair or a current-only/base-only entry. Matched rows show
both scores before and after the change. New, removed and unmatched functions stay
visible separately; a missing counterpart is not a zero score or evidence of an
improvement. Whole-project trends and current hotspots follow as context. An edit
from cognitive complexity 3 to 25 therefore stays visible even when it does not
change the repository maximum, P95 or top twenty functions.

Terminal and CI Markdown previews show up to 100 rows per table, with smaller
previews when needed to fit the output budget. Abbreviated tables explicitly show
their displayed and total row counts. `--report-dir <directory>` saves complete
changed-function tables in `codequality.md` and the full data in `codequality.json`
from the same measurements, without running the analyzer again. `--json` also
retains complete data regardless of the Markdown preview size. The top twenty
repository hotspots remain a bounded background view.

Matching walks each changed file from the top level down. Functions are compared
only with functions of the same kind and name under the parent they already
matched (or at the top level). A function declared on a line the Git diff leaves
unchanged pairs with the function declared on the mapped line
(`unchanged-declaration-line`), provided it still sits in the same class, object
literal or namespace. An unchanged line holds the same text, so this anchors
anonymous callbacks and repeated names such as class constructors and overloads.
Several on one line pair in source order, only when both sides have the same number.

The unchanged line alone does not prove the owner: Git can keep a method's lines
while rewriting the class boundary around it, so a method moved from one class to
the next keeps its declaration line. For TypeScript and JavaScript the runner
parses both revisions of each changed file with the TypeScript compiler API and
records the classes, object literals, namespaces and assignment targets between
each function and its parent function. `X.prototype.run = function () {}` is owned
by the target text `X.prototype.run`. Owners must keep their kind and name; a
different name, such as a renamed class or an object bound to another variable
above an unchanged opening brace, never pairs. A same-named owner is the same when
its own declaration line is unchanged, or when no other owner of its kind has that
name in either revision. When an owner cannot be proven, for example an anonymous
object literal whose opening line changed, or a line where cccc reports more
functions of one name than the parser finds there, the pair is kept only for a
name declared once in the file on each side. Rust and Go owners are not parsed, so
there a repeated name, including closures, stays unmatched. These rows carry
`unmatched-owner`.

Both revisions' text is read from the checkouts cccc scanned: the base from its
temporary worktree before removal, the current side from the working tree. Lines
are counted at `\n` only, as Git and cccc count them, so a U+2028 or U+2029 inside
a string or comment does not shift the parser's lines.

Known limits of the owner check: assignment targets are compared as written (`this.x` and `self.x` are different owners). Members added through
`Object.defineProperty`, `Object.assign` or decorators that rename them are not
attributed. Checkout filters that add or remove lines (smudge filters,
`working-tree-encoding`) can shift the lines Git diffs from the lines cccc scans,
which affects line pairing as a whole, not only owners.

A declaration inside a changed hunk is never paired, even with a lone same-named
function in the same hunk. cccc omits the class, object or impl that owns a member
and reports class and object fields as plain arrows or functions, so an edited
signature cannot be told apart from a removal in one class and an addition in the
next. Such rows carry `changed-declaration`, and their nested functions
`unmatched-parent`. Other unmatched rows carry `no-counterpart` (nothing of that
kind and name in the same place on the other side), `ambiguous-name` or
`anonymous` (unequal counts on one unchanged line), or `no-line-map` (a same-named
function exists but the file has no line map).

File renames are shown as additions and deletions. Type changes, and files removed from the index
but recreated in the working tree, are reported as `replaced` and stay unmatched.
Extraction and stable symbol identity are not inferred. cccc does not report complete function source ranges, so the
section includes all functions in a changed file, including functions whose bodies
did not change. It does not claim that every listed function was edited.
The analyzer also omits enclosing class, impl and receiver identities; the owner check
above recovers them for TypeScript and JavaScript only. A matched row records source
continuity, not a semantic symbol identifier.

When `origin` is a recognized GitHub HTTPS or SSH URL, source links use the exact
measured commits. Base links point to the merge-base SHA. Current links point to
`HEAD` only when the index and working tree are clean, including untracked files.
A dirty comparison explicitly describes working-tree source and leaves current
locations as plain paths and lines, because a committed link would not represent
that source. Locations remain readable when no supported repository URL is found.

The separate **Code quality report** workflow runs these checks on pull requests,
including drafts, and on pushes to `main`. Its job summary contains the comparison
preview, and the `codequality-report` artifact contains the full Markdown and JSON;
manual runs report the selected revision. It does not build or execute the base
revision. `bun run test:codequality` checks the runner with actual TS, Rust and Go
fixtures. No runtime dependency is added to published packages.

`bun run codequality:json --base origin/main` emits an object with `current`,
`base`, `mergeBase`, `changes`, `sources` and `breakdowns`. `changes` retains the
changed-file inventory, matched pairs and both unmatched populations, with matching
evidence or a reason a counterpart was not matched. `sources` records the exact
base revision and, for a clean tree, the current revision; `breakdowns` contains
both measured populations. Without `--base`, JSON is the full cccc report directly.

The analyzer is [cccc v1.9.1](https://github.com/moznion/cccc/tree/v1.9.1).
`cccc.toml` selects TypeScript/JavaScript, Rust and Go. The current repository has
TypeScript and Rust source; Go is ready for future owned packages. Production code,
tests, fixtures, tooling and site scripts are included. Vendored implementations,
provenance snapshots, upstream copies, generated source, dependencies and build
artifacts are excluded by the configuration. The generators and owned adapters
remain in scope. Keep these exclusions tied to source ownership, not score size.

The breakdowns retain production code, tests and tooling, then separate languages
and modules. These are file-path conventions, not semantic ownership analysis:
test/spec files and test/fixture directories are tests; tooling and build/config
paths are tooling; the remaining files are production. Test classification takes
precedence over tooling. Embedded Rust test modules stay in their source file's
area. Modules use Waffle's package/subsystem paths, other package names or the
top-level directory, with a separate group for root files. All measured files and
nested functions contribute to every breakdown dimension. Inspect the relevant
group instead of treating a mixed TS/Rust/Go distribution as a universal scale.

Complexity scores are report-only: a larger number does not introduce a new CI
threshold or an exception baseline. Missing tools, invalid or truncated reports,
reported read/parse errors and empty scans fail visibly. Existing lint, structural, type,
duplicate and test checks still decide whether their own rules pass.

cccc's directory walker can silently skip inaccessible directories. Run on a
readable checkout; the wrapper validates the returned report, not an independent
inventory of every expected source file. Each revision also retains its own
ignore files, so changes to ignore rules can change the measured population.

The report measures two source-level proxies, not correctness or total code
quality. It does not provide NPath, nesting-depth or exit-count metrics.
Rust macros are not expanded, and language constructs map differently to the
shared scoring engine. There is no universal score that makes a function good or
bad. The base comparison reports functions in changed files before aggregate
changes and current hotspots; it is not a per-function ratchet or a stable-symbol
rename tracker. Its matched deltas are evidence to inspect, not proof that code
became easier to maintain. Changing the population of functions can change totals
and percentiles without simplifying existing code.

Read [Maintainable code](maintainable-code.md), run the scorecard before and after
an edit, then inspect the affected code. Preserve behavior, resource lifetimes and
browser runtime performance. Prefer a clear operation with a justified score over
unnecessary helpers, hidden branches or extra allocations that improve a metric.
Review design, lifecycle transitions, cleanup, storage consistency, resource
accounting and the usefulness of the relevant tests separately from complexity.
Use applicable runtime budgets as direct evidence for allocation-sensitive work.

## Duplicate baseline

Pinned jscpd 5.4.1 scans owned TS/JS, Astro, shell and C sources with at least 100
tokens and ten lines. Token matching uses `mild` mode. Structural function matching
is also enabled at similarity `0.8`, with the CLI's default minimum of twenty syntax
tree nodes. jscpd excludes test files from structural matching, but token matching
still covers tests and fixtures. Its configured file pattern does not include Rust;
the separate complexity scorecard covers authored Rust source.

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
repository with a fixed identity, so they need no history, depth or Git identity from the checkout. For operation
sets: a sender with no handler, a handler whose only other reference is not a sender, a declared
operation with no handler, a switch guard outside the named dispatch function, an opcode passed in
a non-opcode flags slot, a caller no runtime export loads (including a types-only export condition,
a shadowed export condition and a bare asset URL), a message payload only logged or passed to a
typed non-sender instead of the outbound send method, an import key deleted after its table, an
undocumented import added through an alias or `Object.assign`, a second conditional import table in
the same file, an operation violation added in the same change, missing operation sections, a
required operation set removed against a pre-adoption base, and a misspelled declaration symbol must
fail; senders reached through a typed client or an inferred local alias, a caller loaded through a
runtime package export or a Node-only `./dist/*.js` export, message payloads bound to local
`as const` values and passed to the outbound send method, and an import table matching its index
must pass. It checks diagnostic evidence as well as exit status, so a
missing tool or an unrelated failure cannot satisfy a probe. Child timeouts and
interrupt signals reach cleanup. Each command owns a process group, and cleanup
retires descendants even after their command leader exits. `finally` removes every
synthetic file. Run it alone with `bun tooling/quality-probes.ts`; do not run it
alongside other checks in the same worktree because its failing sources are intentional.
