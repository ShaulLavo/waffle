# Waffle documentation

Waffle is a POSIX and WASI operating-system kernel built natively for WebAssembly in the browser. A page creates one runtime with `createRuntime()`, and guest processes borrow its shared filesystem, process table, pipes, sockets, terminals, and loopback network.

Start with [Getting started](getting-started.md) to run your first WASI program in a browser tab.

## Start here

- [Getting started](getting-started.md): install `@waffle-os/runtime` and `@waffle-os/base`, add the Vite plugin, write a file, and run a WASI command.
- [How Waffle works](concepts.md): why Waffle targets native WebAssembly instead of CPU emulation, ownership rules, spawn lifecycle, and two-step process kills.
- [Status and roadmap](status.md): what ships today, measured footprint and latency numbers, browser test matrix, known limits, and planned work (Wafflify `fork()`, JSPI, SAFE storage).
- [Troubleshooting](troubleshooting.md): exact error messages and their fixes.

## Core subsystems

- [Architecture and package map](architecture.md): redesigned `@waffle-os/runtime` entry points, capability projections, WASI adapter, and subsystem boundaries.
- [Filesystem modes](vfs.md): `"memory"` and `"fast"` guarantees, IndexedDB and OPFS formats, POSIX modes, lossless byte filenames, advisory/OFD locks, and `VfsError` codes.
- [Storage ownership and lifecycle](storage.md): multi-tab `whenBusy` policies (`"takeover"`, `"wait"`, `"attach"` failover), `flush()`, `writeFileDurable()` receipts, and `@waffle-os/runtime/workspaces`.
- [Processes and IPC](processes.md): PIDs, supervisor, jobs, POSIX signals, cooperative interrupt rewriting, shared-memory pipes, `AF_UNIX` sockets, guest PTYs, WASI threads, memory groups, and dynamic linking.
- [Networking](network.md): lazy Rust `wasm32` TCP/IP stack, runtime-scoped `127.0.0.1` loopback listeners, listener snapshots, and host-injected outbound relays (`@waffle-os/relay`).
- [Programs and userland](programs.md): `@waffle-os/base` (35 MIT/BSD commands), opt-in upstream packages (`awk`, `jq`, `bsdtar`, `diffutils`, `python`, `git`, `gh`, `curl`, `procps`), and the automated SPDX and source-first release gate.

## Guides

- [Run an installed Wasm command](guides/run-an-installed-command.md): use `runtime.run()` and `runtime.spawn()` with streams, deadlines, signals, and compiled modules.
- [Persist the filesystem](guides/persist-the-filesystem.md): keep files across reloads with `mode: "fast"`, durable write receipts, multi-tab `"attach"` failover, and idle workspace administration.
- [Install program packages](guides/install-program-packages.md): declare and install WASI program packages onto a runtime with zero eager downloads.
- [Configure program loading](guides/configure-program-loading.md): mix `preload` and `onDemand`, bound URL downloads, inspect handles, and install trusted host commands.
- [Run a WASI program](guides/run-a-wasi-program.md): compile a custom WAT/WASI module, register it on a runtime, bind launch sockets, and run it.
- [Keep program session state](guides/keep-program-session-state.md): bind workspace reopen, program loading, and startup observers to one page session.
- [Bundlers and production headers](guides/bundlers.md): configure cross-origin isolation headers for production hosts, Vite plugin options, and explicit worker entries for `Bun.build` or `esbuild`.

## Reference

- [Host ABI](host-abi.md): guest WASI and `runtime_*` imports, wait results, startup errors, locks, watches, and permission queries.
- [Preview URL contract](preview.md): `@waffle-os/runtime/preview` and `@waffle-os/runtime/preview/sw` routing to in-tab guest HTTP servers.
- [Committed filesystem watches](filesystem-watch.md): recursive `runtime.filesystem.watch()` and low-level watch semantics.
- [WorkspaceVfs](workspace-vfs.md): read-only snapshots, version leases, and change feeds.
- [Workspace search](workspace-search.md): pull-driven parallel search over a `WorkspaceVfs` via `@waffle-os/runtime/search`.
- [Permissions](permissions.md): POSIX mode bits (`0777` files, `01777` directories), umask, and effective access checks.
- [Unix-domain stream sockets](unix-sockets.md): pathname and Linux abstract `AF_UNIX` sockets inside a runtime.
- [Waiting terminal control](terminal-control.md) and [Terminal lifetime](terminal-lifetime.md): guest PTY sessions and page-side `TerminalAuthority`.
- [Memory groups](memory-groups.md) and [Dynamic linking](linking.md): shared `WebAssembly.Memory` groups and position-independent shared libraries.
- [Shared-memory reservations](shared-memory.md): page-wide ledger and Safari address-space sizing rules.
- [Process identity](process-context.md) and [Process observation](process-observation.md): `hostIdentity`, start-state diagnostics, and operation observation.
- [Runtime startup](runtime-startup.md): `onStartupStage` milestones and timestamps.
- [Browser TCP addresses](browser-network-addresses.md), [Loopback fetch](loopback-fetch.md), [Network lookup](network-lookup.md), and [Network module ABI](network-module.md).
- [Guest libc](wasi-libc.md): patched `wasi-libc` preopen scanning and `runtime_proc.cwd` startup.

## Decisions

- [Development](development.md): repository layout, toolchains, verification commands, and browser suites.
- [Quality gates](quality.md): lint, structural checks (`unknot`), formatting, type checks, and bundle budgets.
- [Private process authority](private-authority.md): keeping runtime capabilities away from guest-mutable JavaScript builtins.
- [Source provenance](bun-patches.md): upstream sources, revisions, patches, and license notices.
- [Architecture Decision Records (ADRs)](adr/):
  - [001. Exact-commit Git pins and package distribution](adr/001-install-as-an-exact-commit-git-dependency.md)
  - [002. The page owns one runtime and guests borrow capabilities](adr/002-page-owns-one-runtime.md)
  - [003. Select filesystem guarantees, not storage backends](adr/003-select-filesystem-guarantees-not-backends.md)
  - [004. Load the process service on first spawn](adr/004-load-the-process-service-on-first-spawn.md)
  - [005. Lazy Rust WebAssembly network module](adr/005-lazy-rust-wasm-network.md)
  - [006. Outbound TCP through an injected connector](adr/006-outbound-tcp-through-an-injected-connector.md)
  - [007. Native relay server](adr/007-native-relay-server.md)
