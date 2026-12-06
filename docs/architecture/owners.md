# Concept owners

Each kernel and runtime concept has one owning module. Only the owner defines or changes the concept's state;
other code calls the owner's API. A descriptor slot, an open description's engine state and a
transport token are separate concepts, each with one owner.

`bun run quality` reads this file. `tooling/owners/check.ts` resolves every production import to a
file and fails when an owner path is missing, when an owner module is imported by a file outside its
allowed callers, when a production file loads a retired import without an exemption for that exact
importer, entry and name, when a transport in "Operation sets" has an operation without both a handler and a sender, when an
exemption or known violation no longer matches the code, or when a change adds a known violation,
an operation violation or an exemption. Change this file and the code in the same pull
request.

Paths are relative to `packages/waffle/`. A path ending in `/` names a directory. Production files
are the package's source directories; `tests/`, `tooling/` and `scripts/` are not production.

## Parties

Callers are named by party or by glob. A file in a party may import the owner modules of every row
that lists the party. An owner's own files may always import each other.

| Party       | Files                                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `process`   | `proc/**`                                                                                                                                                                            |
| `owner`     | `proc/owner/**`, `browser/process-owner-worker.ts`                                                                                                                                   |
| `page`      | `index.ts`, `runtime.ts`, `adapter/host.ts`, `browser/*.ts`, `browser/process-broker/**`, `browser/terminal/**`, `browser/operations/**`, `browser/display/**`                       |
| `shim`      | `adapter/worker.ts`, `browser/worker.ts`, `browser/worker/**`, `browser/preview1-*.ts`, `browser/notification-*.ts`, `proc/abi.ts`, `core/**`, `link/**`, `thread/**`, `vfs/wasi/**` |
| `node`      | `adapter/node.ts`                                                                                                                                                                    |
| `fs-kernel` | `vfs/**`, `browser/fs-worker.ts`, `browser/shared-fs.ts`                                                                                                                             |
| `network`   | `adapter/net.ts`, `browser/net/**`, `browser/preview1-network.ts`, `browser/preview1-socket.ts`                                                                                      |

## Owners

`Owner` names today's module. When a planned change moves the concept, `Change` names it and the
`Changes` table says where the concept goes.

`State` is advisory: the check reports production declarations outside the owner whose names match
the pattern, as candidates for a second store, but never fails on them. A second store can always
be spelled differently; the gates are the caller rule, which keeps the owner's state types inside
the owner and its callers, and conformance tests that read every production path from the owner's
rows, such as `tests/procfs-owner-rows.test.ts`, which today pins the disagreement it will remove.

| Concept                                        | Owner                                                                                                                                                                                                                               | Callers                                                                                                                                | State                               | Change                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------- |
| Process and job ids                            | `proc/identity.ts`                                                                                                                                                                                                                  | `process`, `owner`, `page`, `node`                                                                                                     | `/IdentityAllocator$/`              | `procfs-from-owner`       |
| Process table, tree, zombies, jobs             | `proc/table.ts`, `proc/directory.ts`, `proc/owner/`                                                                                                                                                                                 | `process`, `owner`, `page`, `shim`, `node`                                                                                             | `/Process(Table\|Directory)$/`      | `procfs-from-owner`       |
| Process groups, sessions, controlling terminal | `proc/table.ts`, `proc/directory.ts`                                                                                                                                                                                                | `process`, `owner`, `page`, `shim`, `node`                                                                                             |                                     | `tty-owner`               |
| Spawn, exec, exit                              | `proc/owner/spawn.ts`, `proc/owner/service.ts`                                                                                                                                                                                      | `process`, `owner`, `page`                                                                                                             |                                     | `node-host-owner`         |
| Threads: membership and Worker lifetime        | `proc/owner/`, `thread/runtime-owner.ts`                                                                                                                                                                                            | `process`, `owner`, `page`                                                                                                             |                                     | `thread-lanes`            |
| Signals: dispositions, mask, pending set       | `proc/signals.ts`                                                                                                                                                                                                                   | `process`, `owner`, `page`, `shim`, `node`                                                                                             | `/^Signal(State\|Disposition)$/`    | `signal-delivery`         |
| Signal handler dispatch                        | `proc/abi.ts`                                                                                                                                                                                                                       | `process`, `shim`, `node`                                                                                                              |                                     | `signal-delivery`         |
| Descriptor table, close-on-exec                | `core/descriptors.ts`, `vfs/kernel/ofd.ts`                                                                                                                                                                                          | `process`, `shim`, `page`, `node`, `fs-kernel`                                                                                         | `/(Fd\|Descriptor)Table$/`          | `kernel-descriptors`      |
| Open descriptions, references, cursor          | `core/descriptors.ts`, `core/open-file.ts`                                                                                                                                                                                          | `process`, `shim`, `page`, `node`                                                                                                      |                                     | `kernel-descriptors`      |
| Pipe data plane and holders                    | `proc/pipes.ts`, `proc/pipe/`, `proc/worker-pipes.ts`                                                                                                                                                                               | `process`, `owner`, `page`, `shim`, `node`                                                                                             | `/PipeEnd$/`                        | `retire-test-engines`     |
| Terminals: pairs, termios, line discipline     | `proc/pty.ts`, `vfs/kernel/pty.ts`                                                                                                                                                                                                  | `process`, `page`, `fs-kernel`                                                                                                         | `/Pty(Endpoint\|Manager\|Pair)$/`   | `tty-owner`               |
| `poll` and readiness                           | `core/wasi/poll-locks.ts`                                                                                                                                                                                                           | `shim`                                                                                                                                 |                                     | `signal-delivery`         |
| Sockets                                        | `network/src/`, `browser/net/namespace.ts`, `vfs/worker/socket-scopes.ts`                                                                                                                                                           | `network`, `fs-kernel`                                                                                                                 | `/UnixSocket(Registry\|Endpoint)$/` | `retire-test-engines`     |
| Connector and name resolution                  | `browser/net/host.ts`                                                                                                                                                                                                               | `network`, `browser/notification-wait.ts`                                                                                              |                                     |                           |
| Current directory                              | `proc/worker-client.ts`, `patches/wasi-libc/`, `vfs/kernel/process-table.ts`                                                                                                                                                        | `process`, `owner`, `page`, `shim`, `node`, `fs-kernel`                                                                                |                                     | `kernel-descriptors`      |
| Command startup                                | `proc/worker-client.ts`                                                                                                                                                                                                             | `process`, `owner`, `page`, `shim`, `node`                                                                                             |                                     | `kernel-descriptors`      |
| umask, credentials                             | `vfs/types.ts`, `vfs/permissions.ts`, `vfs/kernel/process-table.ts`                                                                                                                                                                 | `fs-kernel`, `process`, `page`, `workspaces.ts`, `testing/**`                                                                          |                                     |                           |
| File locks                                     | `vfs/locks.ts`                                                                                                                                                                                                                      | `fs-kernel`                                                                                                                            | `/LockManager$/`                    |                           |
| `/proc`, `/dev`                                | `vfs/procfs.ts`, `vfs/devfs.ts`                                                                                                                                                                                                     | `vfs/index.ts`, `vfs/worker/kernel-worker.ts`, `vfs/engine.ts`, `vfs/engine-helpers.ts`, `vfs/ofd.ts`                                  |                                     | `procfs-from-owner`       |
| Executables, launch authority                  | `proc/registry.ts`                                                                                                                                                                                                                  | `process`, `owner`, `page`, `node`, `programs/**`                                                                                      | `/ExecutableRegistry$/`             | `exec-leases`             |
| Path and descriptor operations                 | `vfs/transport/kernel-ops-wasi.ts`, `vfs/transport/kernel-ops-wasi-ext.ts`, `vfs/transport/kernel-ops-p2.ts`, `vfs/transport/kernel-ops-path.ts`                                                                                                                        | `vfs/transport/**`, `vfs/wasi/adapter.ts`                                                                                              |                                     | `kernel-descriptors`      |
| Request transport                              | `vfs/transport/lane-layout.ts`, `proc/owner/lane.ts`, `thread/lane.ts`                                                                                                                                                              | `fs-kernel`, `owner`, `process`, `page`, `shim`                                                                                        |                                     | `thread-lanes`            |
| Preview 1 imports                              | `core/wasi.ts`                                                                                                                                                                                                                      | `shim`, `node`, `adapter/host.ts`                                                                                                      | `/^Wasi$/`                          | `thread-lanes`            |
| Errno                                          | `core/wasi/constants.ts`, `vfs/wasi/errno-map.ts`                                                                                                                                                                                   | `shim`, `fs-kernel`, `process`                                                                                                         | `/^[A-Z][a-z]+Errno$/`              | `retire-test-engines`     |
| Memory groups                                  | `group/`                                                                                                                                                                                                                            | `page`, `shim`, `link/**`                                                                                                              | `/^MemoryGroup(s\|Owner)$/`         |                           |
| Shared-memory ledger                           | `memory/reservations.ts`                                                                                                                                                                                                            | `memory/**`, `page`, `group/**`, `thread/runtime-owner.ts`, `fs-kernel`                                                                | `/SharedMemoryLedger$/`             |                           |
| C sysroot and libc profile                     | `scripts/build-wasi-libc.sh`, `patches/wasi-libc/`                                                                                                                                                                                  |                                                                                                                                        |                                     |                           |
| Rust binding                                   | `../program-support/`, `../process-consumer/`                                                                                                                                                                                       |                                                                                                                                        |                                     | `shared-rust-binding`     |
| Runtime facade and lifecycle                   | `runtime.ts`, `index.ts`, `support.ts`                                                                                                                                                                                              | `adapter/host.ts`, `browser/command-owner.ts`, `browser/run-command.ts`, `proc/start-command.ts`, `programs/**`, `testing/storage-browser.ts`                                                 | `/^Runtime$/`                       |                           |
| Process broker                                 | `browser/process-broker.ts`, `browser/process-broker/`                                                                                                                                                                              | `runtime.ts`, `adapter/host.ts`, `browser/command-owner.ts`, `browser/run-command.ts`, `browser/shared-fs.ts`, `browser/worker.ts`                                                            | `/^BrowserProcessBroker$/`          |                           |
| Guest image Worker bootstrap                   | `browser/preview1-worker.ts`, `browser/worker.ts`, `browser/worker/`                                                                                                                                                                | `runtime.ts`, `support.ts`, `adapter/worker.ts`, `browser/display/owner.ts`, `browser/notification-relay.ts`, `browser/operations/protocol.ts`, `browser/process-broker.ts`, `browser/process-broker/**`, `browser/process-start.ts`, `browser/shared-fs.ts`, `link/worker.ts`, `programs/preview1.ts` |                                     |                           |
| Page operations and status                     | `browser/operations/`                                                                                                                                                                                                               | `runtime.ts`, `browser/process-broker.ts`, `browser/process-broker/**`, `browser/shared-fs.ts`, `browser/preview1-worker.ts`, `browser/worker.ts`, `browser/worker/process-bindings.ts`       | `/^OperationOwner$/`                |                           |
| Startup and runtime diagnostics                | `proc/start-diagnostic.ts`, `browser/diagnostic.ts`                                                                                                                                                                                 | `process`, `page`, `shim`, `node`                                                                                                                                                             |                                     |                           |
| Worker wake and notification relay             | `browser/notification-relay.ts`, `browser/notification-wait.ts`, `browser/notification-blocking-wait.ts`, `browser/notification-worker.ts`                                                                                          | `adapter/host.ts`, `adapter/worker.ts`, `browser/net/host.ts`, `browser/process-broker/process-images.ts`, `browser/worker.ts`                                                                |                                     |                           |
| Page terminal stack                            | `browser/terminal-session.ts`, `browser/terminal/`, `browser/terminal-input.ts`, `browser/terminal-output.ts`, `browser/runtime-terminals.ts`, `browser/terminal-lifetime.ts`, `proc/terminal-lifetime.ts`, `proc/terminal-turn.ts` | `adapter/host.ts`, `adapter/worker.ts`, `browser/operations/guest.ts`, `browser/process-broker.ts`, `browser/process-broker/**`, `browser/run-command.ts`, `browser/worker.ts`, `browser/worker/**`, `proc/abi.ts` |                                     | `tty-owner`               |
| Filesystem engine and rooted views             | `vfs/engine.ts`, `vfs/rooted.ts`                                                                                                                                                                                                    | `fs-kernel`                                                                                                                                                                                   | `/^VfsEngine$/`                     |                           |
| In-memory storage: tmpfs                       | `vfs/tmpfs.ts`, `vfs/tmpfs-budget.ts`                                                                                                                                                                                               | `fs-kernel`                                                                                                                                                                                   |                                     |                           |
| Filesystem watches                             | `vfs/watch.ts`, `vfs/node-watch.ts`                                                                                                                                                                                                 | `fs-kernel`                                                                                                                                                                                   |                                     |                           |
| Shared filesystem host and mounts              | `browser/shared-fs.ts`, `browser/fs-worker.ts`, `vfs/worker/kernel-worker.ts`                                                                                                                                                       | `runtime.ts`, `index.ts`, `workspaces.ts`, `adapter/host.ts`, `adapter/worker.ts`, `testing/filesystem.ts`, `testing/storage-browser.ts`                                                      |                                     | `single-mount-defaults`   |
| Persistent disk storage: OPFS and IndexedDB    | `vfs/diskfs/`, `browser/opfs-io-worker.ts`, `vfs/worker/legacy-format.ts`                                                                                                                                                           | `fs-kernel`, `testing/**`                                                                                                                                                                     | `/^DiskfsDriver$/`                  | `diskfs-format-owner`     |
| Workspace catalog and ownership                | `workspaces.ts`, `vfs/ownership/`, `vfs/diskfs/workspace-catalog.ts`, `vfs/public/workspaces.ts`, `vfs/public/browser-workspaces.ts`, `vfs/public/browser-workspace-disk.ts`, `vfs/public/workspace-metadata.ts`, `vfs/public/workspace-session.ts` | `index.ts`, `browser/shared-fs.ts`, `vfs/diskfs/opfs-disk.ts`, `vfs/public/view.ts`, `vfs/worker/disk-open.ts`, `vfs/worker/kernel-worker.ts`, `vfs/worker/workspace-takeover.ts`, `testing/storage-browser.ts` | `/^TakeoverCoordinator$/`           |                           |
| Public rooted filesystem views                 | `vfs/public/handles.ts`, `vfs/public/view.ts`, `vfs/public/types.ts`                                                                                                                                                                | `fs-kernel`, `index.ts`, `runtime.ts`, `workspaces.ts`, `testing/storage-browser.ts`                                                                                                          |                                     |                           |
| Workspace archive export and import            | `vfs/archive/`                                                                                                                                                                                                                      | `fs-kernel`, `workspaces.ts`                                                                                                                                                                  |                                     |                           |
| Preview router and service worker              | `browser/preview.ts`, `browser/preview-host.ts`, `browser/preview-protocol.ts`, `browser/service-worker.ts`, `preview/`                                                                                                             |                                                                                                                                                                                               | `/^PreviewRouter$/`                 |                           |
| WebGPU service and command stream              | `browser/gpu/`                                                                                                                                                                                                                      | `browser/display/owner.ts`, `browser/worker.ts`                                                                                                                                               |                                     |                           |
| Display surfaces and frames                    | `browser/display/`                                                                                                                                                                                                                  | `runtime.ts`, `browser/process-broker.ts`, `browser/process-broker/**`, `browser/worker.ts`, `browser/gpu/**`                                                                                 |                                     |                           |
| Interrupt rewriting and compile cache          | `interrupt/`                                                                                                                                                                                                                        | `runtime.ts`, `browser/worker.ts`, `thread/**`, `testing/interrupt.ts`                                                                                                                        | `/^InterruptModuleCache$/`          |                           |
| Dynamic linking and Wasm plans                 | `link/`, `group/member.ts`                                                                                                                                                                                                          | `adapter/host.ts`, `browser/process-broker.ts`, `browser/process-broker/**`, `browser/worker.ts`                                                                                              | `/^PreparedLinkPlan$/`              |                           |
| Shared control allocation                      | `memory/control.ts`, `memory/allocator.ts`                                                                                                                                                                                          | `page`, `process`, `shim`, `network`, `fs-kernel`, `memory/**`, `group/**`, `browser/gpu/**`                                                                                                  |                                     | `shared-host-helpers`     |
| Wasm memory declarations                       | `memory/declarations.ts`, `link/metadata.ts`, `interrupt/rewriter-internal.ts`                                                                                                                                                      | `runtime.ts`, `browser/process-broker.ts`, `browser/process-broker/**`, `memory/**`, `interrupt/**`, `link/**`, `proc/registry.ts`, `thread/runtime-owner.ts`                                 |                                     |                           |
| Captured host intrinsics and `waitAsync`       | `proc/intrinsics/`, `proc/intrinsics.ts`, `memory/wait-async.ts`                                                                                                                                                                    | `page`, `process`, `shim`, `fs-kernel`, `network`, `memory/**`, `group/**`, `browser/gpu/**`, `interrupt/wait.ts`, `programs/index.ts`                                                        |                                     | `shared-host-helpers`     |
| Lexical path normalization                     | `core/path.ts`                                                                                                                                                                                                                      | `adapter/worker.ts`, `core/fd-reopen.ts`, `core/index.ts`, `proc/registry.ts`, `vfs/wasi/cooperative.ts`                                                                                      |                                     |                           |
| Outbound TCP, HTTP fetch and address rules     | `browser/net/outbound.ts`, `browser/net/outbound-socket.ts`, `browser/net/helper.ts`, `browser/net/address.ts`, `browser/net/http1.ts`, `browser/net/ring.ts`                                                                       | `network`, `browser/preview.ts`, `browser/preview-host.ts`, `runtime.ts`                                                                                                                      | `/^NetHelper$/`                     |                           |
| Network Wasm module loader                     | `browser/net/buffer-module.ts`, `browser/net/module.ts`                                                                                                                                                                             | `browser/net/namespace.ts`                                                                                                                                                                    |                                     | `single-network-module`   |
| Program packages and installation              | `programs/`                                                                                                                                                                                                                         | `index.ts`, `runtime.ts`, `browser/process-broker/**`                                                                                                                                         | `/^ProgramCollection$/`             | `single-program-catalogs` |
| Browser test page runners                      | `testing/page-runner/`, `testing/browser-runner-lifecycle.ts`                                                                                                                                                                       | `testing/**`                                                                                                                                                                                  |                                     |                           |
| Test filesystem fixture                        | `testing/filesystem.ts`                                                                                                                                                                                                             |                                                                                                                                                                                               |                                     |                           |

Rows with more than one owner split the concept today:

- Descriptor table: `core/descriptors.ts` owns the guest's slots; the close-on-exec bit of the
  filesystem kernel's descriptors lives in `vfs/kernel/ofd.ts`.
- Terminals: `proc/pty.ts` owns the endpoints; termios and line discipline live in
  `vfs/kernel/pty.ts` until `tty-owner`.
- Current directory: `proc/worker-client.ts` passes the launch value and libc keeps the guest's
  live value; `KernelProcessState.cwdRef` in `vfs/kernel/process-table.ts` resolves the filesystem
  kernel's own relative lookups. `kernel-descriptors` makes the filesystem context the one owner.
- Default mounts and disk layout: `browser/shared-fs.ts` supplies `/tmp`, `/run`, `/proc` and
  `/dev` on startup, while `vfs/worker/kernel-worker.ts` keeps an empty-init fallback list until
  `single-mount-defaults` (`testing/filesystem.ts` intentionally keeps its root-only fixture).
  Separately, `vfs/worker/legacy-format.ts` repeats diskfs volume names from
  `vfs/diskfs/opfs-io-worker.ts` until `diskfs-format-owner`.
- Dynamic linking and Wasm memory declarations: `link/` owns dynamic link plans, while
  `group/member.ts` still decodes loose-image `dylink.0` metadata directly. `memory/declarations.ts`
  is the shared Wasm memory-limit decoder, while `link/metadata.ts` and
  `interrupt/rewriter-internal.ts` still decode limits independently (keeping decoder policy local).
- Lexical path normalization: `core/path.ts` owns lexical path normalization inside
  `packages/waffle` (excluding kernel symlink-aware path resolution in `vfs/`); sibling packages
  `packages/gh/src/filesystem.ts` and `packages/git/src/git-context.ts` still carry local copies of
  the same lexical loop.
- Shared control allocation and `waitAsync`: `memory/allocator.ts` and `memory/control.ts` each
  keep a standalone `SharedArrayBuffer` fallback; `browser/net/ring.ts` checks `Atomics.waitAsync`
  availability separately while `memory/wait-async.ts` and `vfs/runtime-bridge.ts` call
  `Atomics.waitAsync` directly instead of routing through `proc/intrinsics/host.ts` until
  `shared-host-helpers`.
- Network Wasm module loader: `browser/net/buffer-module.ts` serves the runtime namespace while
  `browser/net/module.ts` exposes the standalone `./network` loader until `single-network-module`.
- Program catalogs and Git refs: `packages/base` (`package.json` dependencies, `package-artifacts.json`
  and `src/index.ts`), `packages/coreutils` and `packages/python` repeat program or payload
  inventories across manifests, build scripts and runtime code, and `packages/git/src/program.ts`
  keeps `installGitProgram` beside `createGitPackage` until `single-program-catalogs`.
  `packages/git/src/git-revision.ts` and `packages/git/src/git-nested.ts` repeat ref and gitfile
  reads from `git-refs.ts` and `git-context.ts` until `git-ref-unification`.

Concepts with no implementation yet, such as FIFOs, interval timers, resource limits and the
per-thread park word, get a row when their owner lands.

## Changes

| Change                    | Effect                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kernel-descriptors`      | The filesystem kernel's per-context descriptor table (`vfs/kernel/ofd.ts`) and the engine cursor (`vfs/ofd.ts`) become the authority; `core/descriptors.ts` becomes the guest's endpoint cache. The current directory moves to the filesystem context, and libc resolves relative paths through it. Redundant absolute-path request spellings go once the `*_AT` requests have every caller. |
| `procfs-from-owner`       | `/proc` renders from the process owner's rows. `KernelProcessTable`'s task fields, the filesystem kernel's own process ids and `createProcfsHooks` go; the filesystem context it keeps (descriptor table, current directory, caller credentials and umask) stays under a new name. `core/fd-reopen.ts` aliasing goes.                                                                        |
| `tty-owner`               | One terminal owner under `proc/tty/`. `proc/pty.ts`, `vfs/kernel/pty.ts`, the `PTY_IOCTL` request, `KernelProcessTable`'s process group, session and terminal state and its signal delivery go, then the page terminal stack.                                                                                                                                                                |
| `retire-test-engines`     | The filesystem kernel's test-only pipe (`KernelPipeEnd`, `PIPE`) and AF_UNIX engine (`vfs/kernel/unix-socket.ts`, `SOCK_*`) go with their tests ported to the live engines, as do `FirstSpawnStub` and the local errno tables.                                                                                                                                                               |
| `node-host-owner`         | The Node host runs the same owner Worker. `ProcessSupervisor.spawn`, `WorkerProcessClient.spawnAsync` and `proc/node-wasi.ts` go.                                                                                                                                                                                                                                                            |
| `thread-lanes`            | Threads run the main route's imports on their own lanes. `thread/lane.ts`, the thread service and the thread import allowlist go.                                                                                                                                                                                                                                                            |
| `signal-delivery`         | One park word per guest thread, cancel before effect, and a libc-exported handler dispatcher replace polling, the sleep-cell spin and per-program `exit(141)`.                                                                                                                                                                                                                               |
| `exec-leases`             | Exec takes an executable lease from the filesystem. Registry path resolution, the `access_*` imports and `proc/worker-access.ts` go.                                                                                                                                                                                                                                                         |
| `shared-rust-binding`     | One Rust crate replaces `program-support`, `process-consumer` and per-crate bindings.                                                                                                                                                                                                                                                                                                        |
| `single-mount-defaults`   | One production support-mount definition feeds `browser/shared-fs.ts` and `vfs/worker/kernel-worker.ts` (or proves the empty-init fallback can be deleted). `testing/filesystem.ts` keeps its root-only isolated fixture; default-parity tests may read shared entries without changing it.                                                                                                   |
| `diskfs-format-owner`     | `vfs/diskfs/` owns on-disk volume naming and format detection, removing the duplicate names in `vfs/worker/legacy-format.ts`.                                                                                                                                                                                                                                                                |
| `shared-host-helpers`     | `proc/intrinsics/host.ts` owns captured `Atomics.waitAsync` availability and calls across `browser/net/ring.ts`, `memory/wait-async.ts` and `vfs/runtime-bridge.ts`, and one captured standalone `SharedArrayBuffer` fallback backs `memory/control.ts` and `memory/allocator.ts`. The pipe page lease stays separate, and page terminal rings go under `tty-owner`.                                            |
| `single-network-module`   | Runtime callers load the network Wasm engine through `browser/net/buffer-module.ts` and the runtime namespace; the standalone `./network` export (`browser/net/module.ts`) and its Rust host-backed implementation in `network/src/` go.                                                                                                                                                    |
| `single-program-catalogs` | `packages/base/package.json` dependencies are the Base membership source (with `package-artifacts.json` derived or verified from them), one catalog per family drives build and runtime (`packages/base`, `packages/coreutils`, `packages/python`), and `installGitProgram` callers move to `createGitPackage` (already on `defineProgramPackage`) before retiring `installGitProgram`.            |
| `git-ref-unification`     | `packages/git/src/git-revision.ts` and `packages/git/src/git-nested.ts` call `git-refs.ts` and `git-context.ts` for ref-chain walks and gitfile discovery while preserving nested common-directory resolution, loose-before-packed ref order, and command-specific ambiguity and error policies.                                                                                            |

## Retired imports

Production code may not load these names from these entry points. `Names` empty means the whole
module. A namespace import, an `export *`, a side-effect import or a dynamic `import()` of an entry
loads every name it retires.

| Entry                         | Names                                                   | Change                |
| ----------------------------- | ------------------------------------------------------- | --------------------- |
| `vfs/kernel/process-table.ts` | `KernelProcessTable`                                    | `procfs-from-owner`   |
| `vfs/kernel/index.ts`         | `KernelProcessTable`                                    | `procfs-from-owner`   |
| `vfs/kernel/pty.ts`           |                                                         | `tty-owner`           |
| `vfs/kernel/index.ts`         | `KernelPtyEndpoint`, `TermiosLFlag`, `TermiosState`     | `tty-owner`           |
| `vfs/kernel/unix-socket.ts`   |                                                         | `retire-test-engines` |
| `vfs/kernel/index.ts`         | `SCM_MAX_FD`, `SocketShutdownHow`, `UnixSocketEndpoint` | `retire-test-engines` |
| `vfs/kernel/ofd.ts`           | `KernelPipeEnd`, `createKernelPipe`                     | `retire-test-engines` |
| `vfs/kernel/index.ts`         | `createKernelPipe`                                      | `retire-test-engines` |
| `proc/stub.ts`                |                                                         | `retire-test-engines` |
| `proc/node-wasi.ts`           |                                                         | `node-host-owner`     |

## Retired import exemptions

Each row is one existing edge: the importer may load exactly the listed names from the entry, or the
whole module when `Names` is empty. A row goes with the change that retires its entry.

| Importer                             | Entry                         | Names                                                                                                             |
| ------------------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `vfs/kernel/index.ts`                | `vfs/kernel/process-table.ts` | `KernelProcessTable`                                                                                              |
| `vfs/worker/kernel-worker.ts`        | `vfs/kernel/process-table.ts` | `KernelProcessTable`                                                                                              |
| `vfs/worker/socket-scopes.ts`        | `vfs/kernel/process-table.ts` | `KernelProcessTable`                                                                                              |
| `vfs/worker/spawn-host.ts`           | `vfs/kernel/process-table.ts` | `KernelProcessTable`                                                                                              |
| `vfs/transport/kernel-dispatcher.ts` | `vfs/kernel/index.ts`         | `KernelProcessTable`, `KernelPtyEndpoint`                                                                         |
| `vfs/transport/kernel-ops-p2.ts`     | `vfs/kernel/index.ts`         | `KernelProcessTable`, `KernelPtyEndpoint`, `TermiosState`, `SCM_MAX_FD`, `UnixSocketEndpoint`, `createKernelPipe` |
| `vfs/kernel/index.ts`                | `vfs/kernel/pty.ts`           |                                                                                                                   |
| `vfs/kernel/process-table.ts`        | `vfs/kernel/pty.ts`           |                                                                                                                   |
| `vfs/kernel/index.ts`                | `vfs/kernel/unix-socket.ts`   |                                                                                                                   |
| `vfs/kernel/process-table.ts`        | `vfs/kernel/unix-socket.ts`   |                                                                                                                   |
| `vfs/kernel/index.ts`                | `vfs/kernel/ofd.ts`           | `createKernelPipe`                                                                                                |
| `proc/index.ts`                      | `proc/stub.ts`                |                                                                                                                   |
| `adapter/node.ts`                    | `proc/node-wasi.ts`           |                                                                                                                   |

## Operation sets

Each transport's declared operations, senders and handlers must match both ways: every declared
operation has a handler, every handler has a production sender, and every sender has a handler.
A sender counts only in a file that resolved runtime `package.json` exports (in condition key order
per runtime, mapping generated `./dist/*.js` entries back to source and ignoring `types`) can load,
following imports and `new Worker(new URL(…, import.meta.url))` entries; where the file sits does
not matter.

- Opcodes: a handler is a `case` of a switch inside the named dispatch functions. A sender is a
  type-checked call on a value of the sender class from a reachable file, inspecting only the
  opcode parameter slot derived backwards from the named leaf encoder method.
- Messages: a handler is a non-empty `case` of a `switch` on the message parameter's `.type` inside
  the resolved entry dispatch method. A sender is an argument passed to one of the resolved
  outbound method declarations whose parameter is typed as the message union in a reachable sender
  file.
- Guest imports: handlers are the keys actually linked at runtime through the Worker bootstrap and
  Wasi registration paths (plus a static check against conditional duplicate tables in one file).
  Every import a guest source here declares needs a handler; guests outside this repository may
  call any listed import.

An operation set may leave this table only when its declaring file is gone.

| Operations             | Declared                                      | Senders                                                                                                | Handlers                                                                                                                                                                   |
| ---------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VFS requests           | `vfs/transport/lane-layout.ts` `VfsOpcode`    | `vfs/transport/guest-client.ts` `VfsGuestClient` `publishHeader`                                       | `vfs/transport/kernel-dispatcher.ts`, `vfs/transport/kernel-ops-*.ts` `dispatchOp`, `dispatchPathOp`, `dispatchPhase2Op`, `dispatchPhase3Op`, `dispatchWasiOp`, `dispatchWasiExtOp` |
| VFS authority requests | `vfs/transport/lane-layout.ts` `AuthorityOpcode` | `proc/owner/kernel-lane.ts` `LaneKernel` `call`                                                     | `vfs/transport/authority-lane.ts` `serveAuthorityFrame`                                                                                                                            |
| Owner control messages | `proc/owner/service.ts` `OwnerControlMessage` | `browser/process-broker/**`, `proc/**` `ProcessOwnerHost.post`, `ProcessOwnerHost.send`                | `proc/owner/service.ts` `ProcessOwnerService.handle`                                                                                                                       |
| Owner page messages    | `proc/owner/service.ts` `OwnerPageMessage`    | `proc/owner/**` `OwnerPage.postMessage`                                                                | `browser/process-broker/**` `ProcessOwnerHost.message`                                                                                                                     |
| `runtime_proc` imports | `../../docs/host-abi.md` `runtime_proc`       | `patches/`, `../program-support/`, `../process-consumer/`, `../tar/`, `../coreutils/`, `../findutils/` | `proc/abi.ts`, `browser/worker.ts` `imports`, `processImports`                                                                                                             |
| `runtime_fs` imports   | `../../docs/host-abi.md` `runtime_fs`         | `patches/`, `../program-support/`, `../process-consumer/`, `../tar/`, `../coreutils/`, `../findutils/` | `core/wasi.ts` `filesystem`                                                                                                                                                |
| `runtime_shm` imports  | `../../docs/host-abi.md` `runtime_shm`        | `patches/`, `../program-support/`, `../process-consumer/`, `../tar/`, `../coreutils/`, `../findutils/` | `group/member.ts` `imports`                                                                                                                                                |

## Known violations

Disallowed owner imports the check reports today. Each row goes with its change; a row that no
longer occurs fails the check until it is removed.
`tests/procfs-owner-rows.test.ts` is the conformance test for the process table. Until
`procfs-from-owner` makes `/proc` render the owner's rows, it pins today's disagreement between
`/proc` and the owner; that change turns it into a test that the two agree.

| Violation                                           | Change              |
| --------------------------------------------------- | ------------------- |
| `vfs/kernel/process-table.ts imports vfs/procfs.ts` | `procfs-from-owner` |
| `vfs/kernel/pty.ts imports vfs/devfs.ts`            | `tty-owner`         |

## Operation violations

What the operation-set check reports today. Like known violations, a row that no longer occurs
fails the check until it is removed, and no change may add one. `VfsOpcode.POLL` has no change yet
because it serves the filesystem kernel's readiness.

| Violation                                            | Change                |
| ---------------------------------------------------- | --------------------- |
| `VfsOpcode.CHDIR has no production sender`           | `kernel-descriptors`  |
| `VfsOpcode.CHMOD has no production sender`           | `kernel-descriptors`  |
| `VfsOpcode.DUP has no production sender`             | `kernel-descriptors`  |
| `VfsOpcode.DUP2 has no production sender`            | `kernel-descriptors`  |
| `VfsOpcode.FCNTL_FD has no production sender`        | `kernel-descriptors`  |
| `VfsOpcode.GETCWD has no production sender`          | `kernel-descriptors`  |
| `VfsOpcode.LINK has no production sender`            | `kernel-descriptors`  |
| `VfsOpcode.MKDIR has no production sender`           | `kernel-descriptors`  |
| `VfsOpcode.PIPE has no production sender`            | `retire-test-engines` |
| `VfsOpcode.POLL has no production sender`            |                       |
| `VfsOpcode.PTY_IOCTL has no production sender`       | `tty-owner`           |
| `VfsOpcode.READDIR has no production sender`         | `kernel-descriptors`  |
| `VfsOpcode.READLINK has no production sender`        | `kernel-descriptors`  |
| `VfsOpcode.READ_FILE_FUSED has no production sender` | `kernel-descriptors`  |
| `VfsOpcode.RENAME has no production sender`          | `kernel-descriptors`  |
| `VfsOpcode.RMDIR has no production sender`           | `kernel-descriptors`  |
| `VfsOpcode.SEEK has no production sender`            | `kernel-descriptors`  |
| `VfsOpcode.SET_TIMES has no production sender`       | `kernel-descriptors`  |
| `VfsOpcode.SOCK_ACCEPT has no production sender`     | `retire-test-engines` |
| `VfsOpcode.SOCK_BIND has no production sender`       | `retire-test-engines` |
| `VfsOpcode.SOCK_CONNECT has no production sender`    | `retire-test-engines` |
| `VfsOpcode.SOCK_CREATE has no production sender`     | `retire-test-engines` |
| `VfsOpcode.SOCK_LISTEN has no production sender`     | `retire-test-engines` |
| `VfsOpcode.SOCK_PAIR has no production sender`       | `retire-test-engines` |
| `VfsOpcode.SOCK_RECV has no production sender`       | `retire-test-engines` |
| `VfsOpcode.SOCK_SEND has no production sender`       | `retire-test-engines` |
| `VfsOpcode.SOCK_SHUTDOWN has no production sender`   | `retire-test-engines` |
| `VfsOpcode.STAT has no production sender`            | `kernel-descriptors`  |
| `VfsOpcode.SYMLINK has no production sender`         | `kernel-descriptors`  |
| `VfsOpcode.TRUNCATE has no production sender`        | `kernel-descriptors`  |
| `VfsOpcode.UNLINK has no production sender`          | `kernel-descriptors`  |
| `runtime_proc.default_signal has two handlers`       | `signal-delivery`     |
| `runtime_proc.fd_kind has two handlers`              | `kernel-descriptors`  |
| `runtime_proc.fd_reopen has two handlers`            | `kernel-descriptors`  |
| `runtime_proc.interrupted has two handlers`          | `signal-delivery`     |
| `runtime_proc.signal has two handlers`               | `signal-delivery`     |
| `runtime_proc.signal_mask has two handlers`          | `signal-delivery`     |
| `runtime_proc.signal_pending has two handlers`       | `signal-delivery`     |

## Reference owners (outside `packages/waffle`)

These owners live outside `packages/waffle`'s checked production set (sibling packages, repository
tools, CI actions and the site). `tooling/owners/check.ts` does not enforce caller rules on them.

| Concept                                       | Owner                                                                                                                                                                                                    | Change                    |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| TCP relay server and client                   | `../waffle-relay/server/src/`, `../waffle-relay/src/`                                                                                                                                                    |                           |
| Program family catalogs and payload manifests | `../base/package.json`, `../base/src/index.ts`, `../coreutils/src/index.ts`, `../coreutils/scripts/programs.ts`, `../python/src/python-payload.ts`, `../python/scripts/python-source.ts`, `../git/src/program.ts` | `single-program-catalogs` |
| Git repository and ref resolution             | `../git/src/git-refs.ts`, `../git/src/git-context.ts`, `../git/src/git-nested.ts`, `../git/src/git-revision.ts`                                                                                          | `git-ref-unification`     |
| GitHub CLI HTTP transport and path helper     | `../gh/src/transport.ts`, `../gh/src/filesystem.ts`                                                                                                                                                      |                           |
| Program packaging, sources and notices        | `../../tools/program-package.ts`, `../../tools/program-optimize.ts`, `../../.github/actions/program-optimizer/action.yml`, `../../tools/program-source-archive.ts`, `../../tools/program-notices.ts`, `../../tools/program-license-closure.ts`, `../../scripts/program-release.ts`, `../coreutils/scripts/build-family.ts` |                           |
| Build-child teardown and test hosts           | `scripts/owned-command.ts`, `../../tools/program-wasi-command.ts`, `../../tools/family-acceptance.ts`, `../../tools/program-test-root.ts`                                                                |                           |
| CI toolchains and fixture producers           | `../../.github/actions/setup-tools/action.yml`, `tooling/build-network.ts`, `scripts/build-thread-fixture.ts`, `scripts/threads-fixture-producer.test.ts`, `scripts/c-threads-fixture-producer.test.ts`, `tooling/build-gpu-fixture.ts` |                           |
| Site facts                                    | `../../site/src/components/Home.astro`                                                                                                                                                                   |                           |
