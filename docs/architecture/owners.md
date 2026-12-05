# Concept owners

Each kernel concept has one owning module. Only the owner defines or changes the concept's state;
other code calls the owner's API. A descriptor slot, an open description's engine state and a
transport token are separate concepts, each with one owner.

`bun run quality` reads this file. `tooling/owners/check.ts` fails when an owner path is missing,
when a production file imports an owner module without being an allowed caller, when a module
outside an owner declares or constructs the concept's state, or when a retired import exemption no
longer matches the code. `oxlint.config.ts` turns the retired imports below
into `no-restricted-imports` errors. Change this file and the code in the same pull request.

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
| `root`      | `runtime.ts`, `browser/process-owner-worker.ts`, `browser/fs-worker.ts`, `vfs/worker/kernel-worker.ts`, `vfs/engine.ts`                                                              |
| `network`   | `adapter/net.ts`, `browser/net/**`, `browser/preview1-network.ts`, `browser/preview1-socket.ts`                                                                                      |

## Owners

`Owner` names today's module. When a planned change moves the concept, `Change` names it and the
`Changes` table says where the concept goes.

`State` names the concept's state. A `/pattern/` matches the names of classes, interfaces, type
aliases, enums and exported constants that hold it: a production module outside the owner that
declares a matching name is a second store and fails. A plain class name is the owner's store:
only the owner and the `root` party may construct it.

| Concept                                        | Owner                                                                                                        | Callers                                                                                               | State                                                                      | Change                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------- |
| Process and job ids                            | `proc/identity.ts`                                                                                           | `process`, `owner`, `page`, `node`                                                                    | `/IdentityAllocator$/`                                                     | `procfs-from-owner`   |
| Process table, tree, zombies, jobs             | `proc/table.ts`, `proc/directory.ts`, `proc/owner/`                                                          | `process`, `owner`, `page`, `shim`, `node`                                                            | `/Process(Table\|Directory)$/`, `ProcessTable`                             | `procfs-from-owner`   |
| Process groups, sessions, controlling terminal | `proc/table.ts`, `proc/directory.ts`                                                                         | `process`, `owner`, `page`, `shim`, `node`                                                            |                                                                            | `tty-owner`           |
| Spawn, exec, exit                              | `proc/owner/spawn.ts`, `proc/owner/service.ts`                                                               | `process`, `owner`, `page`                                                                            | `ProcessOwnerService`                                                      | `node-host-owner`     |
| Threads: membership and Worker lifetime        | `proc/owner/`, `thread/runtime-owner.ts`                                                                     | `process`, `owner`, `page`                                                                            |                                                                            | `thread-lanes`        |
| Signals: dispositions, mask, pending set       | `proc/signals.ts`                                                                                            | `process`, `owner`, `page`, `shim`, `node`                                                            | `/^Signal(State\|Disposition)$/`                                           | `signal-delivery`     |
| Signal handler dispatch                        | `proc/abi.ts`                                                                                                | `process`, `shim`, `node`                                                                             |                                                                            | `signal-delivery`     |
| Descriptor table, close-on-exec                | `core/descriptors.ts`                                                                                        | `process`, `shim`, `page`, `node`                                                                     | `/(Fd\|Descriptor)Table$/`                                                 | `kernel-descriptors`  |
| Open descriptions, references, cursor          | `core/descriptors.ts`, `core/open-file.ts`                                                                   | `process`, `shim`, `page`, `node`                                                                     |                                                                            | `kernel-descriptors`  |
| Pipe data plane and holders                    | `proc/pipes.ts`, `proc/pipe/`, `proc/worker-pipes.ts`                                                        | `process`, `owner`, `page`, `shim`, `node`                                                            | `/PipeEnd$/`                                                               | `retire-test-engines` |
| Terminals: pairs, termios, line discipline     | `proc/pty.ts`                                                                                                | `process`, `page`                                                                                     | `/Pty(Endpoint\|Manager\|Pair)$/`                                          | `tty-owner`           |
| `poll` and readiness                           | `core/wasi/poll-locks.ts`                                                                                    | `shim`                                                                                                |                                                                            | `signal-delivery`     |
| Sockets                                        | `network/src/`, `browser/net/namespace.ts`, `vfs/worker/socket-scopes.ts`                                    | `network`, `fs-kernel`                                                                                | `/UnixSocket(Registry\|Endpoint)$/`, `NetNamespace`, `SocketScopeRegistry` | `retire-test-engines` |
| Connector and name resolution                  | `browser/net/host.ts`                                                                                        | `network`, `browser/notification-wait.ts`                                                             |                                                                            |                       |
| Current directory                              | `proc/worker-client.ts`, `patches/wasi-libc/`                                                                | `process`, `owner`, `page`, `shim`, `node`                                                            |                                                                            | `kernel-descriptors`  |
| Command startup                                | `proc/worker-client.ts`                                                                                      | `process`, `owner`, `page`, `shim`, `node`                                                            |                                                                            | `kernel-descriptors`  |
| umask, credentials                             | `vfs/types.ts`, `vfs/permissions.ts`, `vfs/kernel/process-table.ts`                                          | `fs-kernel`, `process`, `page`, `workspaces.ts`, `testing/**`                                         |                                                                            |                       |
| File locks                                     | `vfs/locks.ts`                                                                                               | `fs-kernel`                                                                                           | `/LockManager$/`, `VfsLockManager`                                         |                       |
| `/proc`, `/dev`                                | `vfs/procfs.ts`, `vfs/devfs.ts`                                                                              | `vfs/index.ts`, `vfs/worker/kernel-worker.ts`, `vfs/engine.ts`, `vfs/engine-helpers.ts`, `vfs/ofd.ts` |                                                                            | `procfs-from-owner`   |
| Executables, launch authority                  | `proc/registry.ts`                                                                                           | `process`, `owner`, `page`, `node`, `programs/**`                                                     | `/ExecutableRegistry$/`, `ExecutableRegistry`                              | `exec-leases`         |
| Path and descriptor operations                 | `vfs/transport/kernel-ops-wasi.ts`, `vfs/transport/kernel-ops-wasi-ext.ts`, `vfs/transport/kernel-ops-p2.ts` | `vfs/transport/**`, `vfs/wasi/adapter.ts`                                                             |                                                                            | `kernel-descriptors`  |
| Request transport                              | `vfs/transport/lane-layout.ts`, `proc/owner/lane.ts`, `thread/lane.ts`                                       | `fs-kernel`, `owner`, `process`, `page`, `shim`                                                       |                                                                            | `thread-lanes`        |
| Preview 1 imports                              | `core/wasi.ts`                                                                                               | `shim`, `node`, `adapter/host.ts`                                                                     | `/^Wasi$/`                                                                 | `thread-lanes`        |
| Errno                                          | `core/wasi/constants.ts`, `vfs/wasi/errno-map.ts`                                                            | `shim`, `fs-kernel`, `process`                                                                        | `/^[A-Z][a-z]+Errno$/`                                                     | `retire-test-engines` |
| Memory groups                                  | `group/`                                                                                                     | `page`, `shim`, `link/**`                                                                             | `/^MemoryGroup(s\|Owner)$/`, `MemoryGroups`                                |                       |
| Shared-memory ledger                           | `memory/reservations.ts`                                                                                     | `memory/**`, `page`, `group/**`, `thread/runtime-owner.ts`, `fs-kernel`                               | `/SharedMemoryLedger$/`, `SharedMemoryLedger`                              |                       |
| C sysroot and libc profile                     | `scripts/build-wasi-libc.sh`, `patches/wasi-libc/`                                                           |                                                                                                       |                                                                            |                       |
| Rust binding                                   | `../program-support/`, `../process-consumer/`                                                                |                                                                                                       |                                                                            | `shared-rust-binding` |

Concepts with no implementation yet, such as FIFOs, interval timers, resource limits and the
per-thread park word, get a row when their owner lands.

## Changes

| Change                | Effect                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kernel-descriptors`  | The filesystem kernel's per-context descriptor table (`vfs/kernel/ofd.ts`) and the engine cursor (`vfs/ofd.ts`) become the authority; `core/descriptors.ts` becomes the guest's endpoint cache. The current directory moves to the filesystem context, and libc resolves relative paths through it. Redundant absolute-path request spellings go once the `*_AT` requests have every caller. |
| `procfs-from-owner`   | `/proc` renders from the process owner's rows. `KernelProcessTable`'s task fields, the filesystem kernel's own process ids and `createProcfsHooks` go; the filesystem context it keeps (descriptor table, current directory, caller credentials and umask) stays under a new name. `core/fd-reopen.ts` aliasing goes.                                                                        |
| `tty-owner`           | One terminal owner under `proc/tty/`. `proc/pty.ts`, `vfs/kernel/pty.ts`, the `PTY_IOCTL` request, `KernelProcessTable`'s process group, session and terminal state and its signal delivery go, then the page terminal stack.                                                                                                                                                                |
| `retire-test-engines` | The filesystem kernel's test-only pipe (`KernelPipeEnd`, `PIPE`) and AF_UNIX engine (`vfs/kernel/unix-socket.ts`, `SOCK_*`) go with their tests ported to the live engines, as do `FirstSpawnStub` and the local errno tables.                                                                                                                                                               |
| `node-host-owner`     | The Node host runs the same owner Worker. `ProcessSupervisor.spawn`, `WorkerProcessClient.spawnAsync` and `proc/node-wasi.ts` go.                                                                                                                                                                                                                                                            |
| `thread-lanes`        | Threads run the main route's imports on their own lanes. `thread/lane.ts`, the thread service and the thread import allowlist go.                                                                                                                                                                                                                                                            |
| `signal-delivery`     | One park word per guest thread, cancel before effect, and a libc-exported handler dispatcher replace polling, the sleep-cell spin and per-program `exit(141)`.                                                                                                                                                                                                                               |
| `exec-leases`         | Exec takes an executable lease from the filesystem. Registry path resolution, the `access_*` imports and `proc/worker-access.ts` go.                                                                                                                                                                                                                                                         |
| `shared-rust-binding` | One Rust crate replaces `program-support`, `process-consumer` and per-crate bindings.                                                                                                                                                                                                                                                                                                        |

## Retired imports

Production code may not import these names from these entry points. `Names` empty means the whole
module. Each allowed importer is one existing edge; it is removed with the change that deletes it.

| Entry                         | Names                                                   | Change                | Allowed importers                                                                                               |
| ----------------------------- | ------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------- |
| `vfs/kernel/process-table.ts` | `KernelProcessTable`                                    | `procfs-from-owner`   | `vfs/kernel/index.ts`, `vfs/worker/kernel-worker.ts`, `vfs/worker/socket-scopes.ts`, `vfs/worker/spawn-host.ts` |
| `vfs/kernel/index.ts`         | `KernelProcessTable`                                    | `procfs-from-owner`   | `vfs/transport/kernel-dispatcher.ts`, `vfs/transport/kernel-ops-p2.ts`                                          |
| `vfs/kernel/pty.ts`           |                                                         | `tty-owner`           | `vfs/kernel/index.ts`, `vfs/kernel/process-table.ts`                                                            |
| `vfs/kernel/index.ts`         | `KernelPtyEndpoint`, `TermiosLFlag`, `TermiosState`     | `tty-owner`           | `vfs/transport/kernel-dispatcher.ts`, `vfs/transport/kernel-ops-p2.ts`                                          |
| `vfs/kernel/unix-socket.ts`   |                                                         | `retire-test-engines` | `vfs/kernel/index.ts`, `vfs/kernel/process-table.ts`                                                            |
| `vfs/kernel/index.ts`         | `SCM_MAX_FD`, `SocketShutdownHow`, `UnixSocketEndpoint` | `retire-test-engines` | `vfs/transport/kernel-ops-p2.ts`                                                                                |
| `vfs/kernel/ofd.ts`           | `KernelPipeEnd`, `createKernelPipe`                     | `retire-test-engines` | `vfs/kernel/index.ts`                                                                                           |
| `vfs/kernel/index.ts`         | `createKernelPipe`                                      | `retire-test-engines` | `vfs/transport/kernel-ops-p2.ts`                                                                                |
| `proc/stub.ts`                |                                                         | `retire-test-engines` | `proc/index.ts`                                                                                                 |
| `proc/node-wasi.ts`           |                                                         | `node-host-owner`     | `adapter/node.ts`                                                                                               |

## Known violations

What the owners check reports today: second stores and disallowed imports. Each row goes with its
change; a row that no longer occurs fails the check until it is removed. `ProcessFdTable` is the
descriptor table's destination: `kernel-descriptors` moves the owner to it rather than deleting it.

| Violation                                                 | Change                |
| --------------------------------------------------------- | --------------------- |
| `vfs/kernel/process-table.ts declares KernelProcessTable` | `procfs-from-owner`   |
| `vfs/kernel/process-table.ts imports vfs/procfs.ts`       | `procfs-from-owner`   |
| `vfs/kernel/ofd.ts declares ProcessFdTable`               | `kernel-descriptors`  |
| `vfs/kernel/ofd.ts declares KernelPipeEnd`                | `retire-test-engines` |
| `vfs/kernel/unix-socket.ts declares UnixSocketRegistry`   | `retire-test-engines` |
| `vfs/kernel/unix-socket.ts declares UnixSocketEndpoint`   | `retire-test-engines` |
| `vfs/kernel/pty.ts declares KernelPtyPair`                | `tty-owner`           |
| `vfs/kernel/pty.ts declares KernelPtyEndpoint`            | `tty-owner`           |
| `vfs/kernel/pty.ts declares KernelPtyManager`             | `tty-owner`           |
| `vfs/kernel/pty.ts imports vfs/devfs.ts`                  | `tty-owner`           |
| `proc/supervisor.ts constructs ProcessTable`              | `node-host-owner`     |
| `core/control/errors.ts declares ProcessErrno`            | `retire-test-engines` |
| `group/protocol.ts declares GroupErrno`                   | `retire-test-engines` |
| `proc/pipe/control.ts declares PipeErrno`                 | `retire-test-engines` |
