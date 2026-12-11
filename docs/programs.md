# Programs and userland

Waffle ships real upstream Unix tools compiled to `wasm32-wasip1`, plus host-integrated commands and optional language runtimes. Every program package is declarative: installing a package writes tiny executable markers into the VFS and registers metadata without downloading or compiling any WebAssembly bytes until a command first runs.

## Installing `@waffle-os/base`

`@waffle-os/base` bundles 36 everyday utilities under strictly permissive licenses (MIT and BSD). Pass it to `createRuntime()` or `runtime.programs.onDemand()`:

```ts
import { createRuntime } from "@waffle-os/runtime"
import { base } from "@waffle-os/base"

const runtime = createRuntime({
  programs: { onDemand: [base] },
})

await runtime.programs.ready
console.log(runtime.programs.path) // ["/usr/bin", "/bin"]
```

You can also pick individual utilities from any family package (`coreutils.pick("ls", "cat", "tr")`) or preload critical commands before user input arrives (`programs: { preload: [coreutils.pick("ls", "cat")], onDemand: [base] }`). See [Configure program loading](guides/configure-program-loading.md) for download limits, cancellation, handle inspection, and uninstall rules.

## Package catalog

### Permissive base bundle (`@waffle-os/base`)

| Package                | Commands                                                                                                                                                                                                                                                                    | Upstream source                                              | License         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------- |
| `@waffle-os/coreutils` | `cat`, `cp`, `cut`, `date`, `dd`, `echo`, `env`, `head`, `ls`, `mkdir`, `mv`, `nl`, `rm`, `seq`, `sort`, `tail`, `touch`, `tr`, `uniq`, `wc`, `which`, `clear`, `b2sum`, `cksum`, `md5sum`, `sha1sum`, `sha224sum`, `sha256sum`, `sha384sum`, `sha512sum`, `sum` (31 total) | uutils coreutils 0.13.0, ncurses 6.6 `clear`, Waffle `which` | MIT             |
| `@waffle-os/findutils` | `find`, `xargs`                                                                                                                                                                                                                                                             | uutils findutils (WASI build)                                | MIT             |
| `@waffle-os/grep`      | `grep`                                                                                                                                                                                                                                                                      | FreeBSD `grep` 2.6.0-FreeBSD                                 | BSD-2-Clause    |
| `@waffle-os/ripgrep`   | `rg`                                                                                                                                                                                                                                                                        | ripgrep 15.2.0                                               | MIT / Unlicense |
| `@waffle-os/sed`       | `sed`                                                                                                                                                                                                                                                                       | uutils sed                                                   | MIT             |

### Opt-in packages

Heavyweight runtimes, copyleft tools, and network-capable CLIs are opt-in packages so applications keep full control over bundle size, license policy, and network capabilities. Packages marked "In-repo" are built and staged through the [program release workflow](program-release.md) and are not yet published on npm.

| Package                | Commands               | Upstream source                                                                | License                                      | Distribution |
| ---------------------- | ---------------------- | ------------------------------------------------------------------------------ | -------------------------------------------- | ------------ |
| `@waffle-os/git`       | `git`                  | isomorphic-git 1.44.5 with code adapted from Git v2.56.0 (local Git CLI + API) | GPL-2.0-only                                 | npm          |
| `@waffle-os/python`    | `python`               | CPython 3.15.2 + standard library                                              | PSF-2.0                                      | npm          |
| `@waffle-os/awk`       | `awk`                  | The One True Awk (20260426)                                                    | Lucent permissive                            | In-repo      |
| `@waffle-os/jq`        | `jq`                   | jqlang/jq 1.8.2 + Oniguruma 6.9.10                                             | MIT / ICU / BSD-3-Clause / BSD-2-Clause      | In-repo      |
| `@waffle-os/tar`       | `tar`                  | libarchive 3.8.11 `bsdtar` + zlib 1.4                                          | BSD-2-Clause / BSD-3-Clause / CC0-1.0 / Zlib | In-repo      |
| `@waffle-os/diffutils` | `diff`, `cmp`          | GNU diffutils 3.12                                                             | GPL-3.0-or-later                             | In-repo      |
| `@waffle-os/gh`        | `gh`                   | Waffle GitHub CLI adapter (page-thread host command)                           | MIT                                          | In-repo      |
| `@waffle-os/curl`      | `curl`                 | Fetch-backed HTTP CLI (page-thread host command)                               | MIT                                          | In-repo      |
| `@waffle-os/procps`    | `ps`, `pgrep`, `pkill` | Waffle process-table host commands (page-thread)                               | MIT                                          | In-repo      |

Exact SPDX closures and third-party license texts live in each package's `sources.lock.json` under `packages/`.

## Automated SPDX and source provenance gate

Every program package in this monorepo declares its exact pinned upstream archive URL, SHA-256 hash, patches, and license files in `sources.lock.json` and `package-artifacts.json`. Before packing or releasing any program package, `tools/program-package.ts` and `tools/program-spdx.ts` enforce:

- **SPDX license closure:** `@waffle-os/base` accepts only permissive licenses; copyleft packages, `@waffle-os/git` (GPL-2.0-only) and `@waffle-os/diffutils` (GPL-3.0-or-later), stay strictly opt-in and emit verified notice and corresponding-source metadata.
- **Shared command-cwd startup:** C and Rust WASI binaries link Waffle's patched `wasi-libc` startup object (`__waffle_init_command_cwd`) so `_start` initializes `cwd` from `runtime_proc.cwd` before constructors and `main`. See [Guest libc](wasi-libc.md).
- **WASI guest verification and stripping:** `verifyWasiGuest` from `@waffle-os/runtime/tooling` verifies imports, memory bounds, and function names, and `stripWasmNames` performs the separate name-section stripping step before packaging.

## Packaging your own WASI program

Any `wasm32-wasip1` command that exports `_start` and memory can be packaged with `defineProgramPackage` from `@waffle-os/runtime/programs`:

```ts
import { defineProgramPackage } from "@waffle-os/runtime/programs"

export const myTools = defineProgramPackage({
  name: "my-tools",
  programs: [
    {
      path: "/usr/bin/hello",
      aliases: ["/bin/hello"],
      wasm: new URL("./hello.wasm", import.meta.url),
    },
  ],
})
```

Install it with `await runtime.programs.onDemand(myTools)` or `installPrograms(runtime, [myTools])`. Because Waffle's default `preview1` worker handles launch and terminal propagation automatically, you do not need to write a custom launcher. See [Install program packages](guides/install-program-packages.md) and [Run a WASI program](guides/run-a-wasi-program.md).

## Ecosystem built on Waffle

Separate repositories ship full shells, language runtimes, and applications that borrow a Waffle runtime:

- **[Bash Web](https://github.com/waffle-computer/bash-web):** Interactive POSIX/Bash shell (`installBash`, `startBash`, `runBash`, `createShell`) with pipelines, job control, and Ghostty / xterm.js terminal binding.
- **[Bun in the browser](https://bun.waffleos.dev/):** Browser build of Bun (`installBun`, `bunMemoryPolicy`) running TypeScript, JavaScript, package installs, and framework dev servers on Waffle.
- **[Sprockt](https://sprockt.dev/):** Browser IDE combining Waffle storage, Bash Web, Git, dev servers, and live Service Worker previews.
