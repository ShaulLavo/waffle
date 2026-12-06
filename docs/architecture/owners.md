# Concept owners

Each kernel concept has one owning module. Only the owner defines or changes the concept's state;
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

| Concept                                        | Owner                                                                                                        | Callers                                                                                               | State                               | Change                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ----------------------------------- | --------------------- |
| Process and job ids                            | `proc/identity.ts`                                                                                           | `process`, `owner`, `page`, `node`                                                                    | `/IdentityAllocator$/`              | `procfs-from-owner`   |
| Process table, tree, zombies, jobs             | `proc/table.ts`, `proc/directory.ts`, `proc/owner/`                                                          | `process`, `owner`, `page`, `shim`, `node`                                                            | `/Process(Table\|Directory)$/`      | `procfs-from-owner`   |
| Process groups, sessions, controlling terminal | `proc/table.ts`, `proc/directory.ts`                                                                         | `process`, `owner`, `page`, `shim`, `node`                                                            |                                     | `tty-owner`           |
| Spawn, exec, exit                              | `proc/owner/spawn.ts`, `proc/owner/service.ts`                                                               | `process`, `owner`, `page`                                                                            |                                     | `node-host-owner`     |
| Threads: membership and Worker lifetime        | `proc/owner/`, `thread/runtime-owner.ts`                                                                     | `process`, `owner`, `page`                                                                            |                                     | `thread-lanes`        |
| Signals: dispositions, mask, pending set       | `proc/signals.ts`                                                                                            | `process`, `owner`, `page`, `shim`, `node`                                                            | `/^Signal(State\|Disposition)$/`    | `signal-delivery`     |
| Signal handler dispatch                        | `proc/abi.ts`                                                                                                | `process`, `shim`, `node`                                                                             |                                     | `signal-delivery`     |
| Descriptor table, close-on-exec                | `core/descriptors.ts`, `vfs/kernel/ofd.ts`                                                                   | `process`, `shim`, `page`, `node`, `fs-kernel`                                                        | `/(Fd\|Descriptor)Table$/`          | `kernel-descriptors`  |
| Open descriptions, references, cursor          | `core/descriptors.ts`, `core/open-file.ts`                                                                   | `process`, `shim`, `page`, `node`                                                                     |                                     | `kernel-descriptors`  |
| Pipe data plane and holders                    | `proc/pipes.ts`, `proc/pipe/`, `proc/worker-pipes.ts`                                                        | `process`, `owner`, `page`, `shim`, `node`                                                            | `/PipeEnd$/`                        | `retire-test-engines` |
| Terminals: pairs, termios, line discipline     | `proc/pty.ts`, `vfs/kernel/pty.ts`                                                                           | `process`, `page`, `fs-kernel`                                                                        | `/Pty(Endpoint\|Manager\|Pair)$/`   | `tty-owner`           |
| `poll` and readiness                           | `core/wasi/poll-locks.ts`                                                                                    | `shim`                                                                                                |                                     | `signal-delivery`     |
| Sockets                                        | `network/src/`, `browser/net/namespace.ts`, `vfs/worker/socket-scopes.ts`                                    | `network`, `fs-kernel`                                                                                | `/UnixSocket(Registry\|Endpoint)$/` | `retire-test-engines` |
| Connector and name resolution                  | `browser/net/host.ts`                                                                                        | `network`, `browser/notification-wait.ts`                                                             |                                     |                       |
| Current directory                              | `proc/worker-client.ts`, `patches/wasi-libc/`, `vfs/kernel/process-table.ts`                                 | `process`, `owner`, `page`, `shim`, `node`, `fs-kernel`                                               |                                     | `kernel-descriptors`  |
| Command startup                                | `proc/worker-client.ts`                                                                                      | `process`, `owner`, `page`, `shim`, `node`                                                            |                                     | `kernel-descriptors`  |
| umask, credentials                             | `vfs/types.ts`, `vfs/permissions.ts`, `vfs/kernel/process-table.ts`                                          | `fs-kernel`, `process`, `page`, `workspaces.ts`, `testing/**`                                         |                                     |                       |
| File locks                                     | `vfs/locks.ts`                                                                                               | `fs-kernel`                                                                                           | `/LockManager$/`                    |                       |
| `/proc`, `/dev`                                | `vfs/procfs.ts`, `vfs/devfs.ts`                                                                              | `vfs/index.ts`, `vfs/worker/kernel-worker.ts`, `vfs/engine.ts`, `vfs/engine-helpers.ts`, `vfs/ofd.ts` |                                     | `procfs-from-owner`   |
| Executables, launch authority                  | `proc/registry.ts`                                                                                           | `process`, `owner`, `page`, `node`, `programs/**`                                                     | `/ExecutableRegistry$/`             | `exec-leases`         |
| Path and descriptor operations                 | `vfs/transport/kernel-ops-wasi.ts`, `vfs/transport/kernel-ops-wasi-ext.ts`, `vfs/transport/kernel-ops-p2.ts`, `vfs/transport/kernel-ops-path.ts` | `vfs/transport/**`, `vfs/wasi/adapter.ts`                                                             |                                     | `kernel-descriptors`  |
| Request transport                              | `vfs/transport/lane-layout.ts`, `proc/owner/lane.ts`, `thread/lane.ts`                                       | `fs-kernel`, `owner`, `process`, `page`, `shim`                                                       |                                     | `thread-lanes`        |
| Preview 1 imports                              | `core/wasi.ts`                                                                                               | `shim`, `node`, `adapter/host.ts`                                                                     | `/^Wasi$/`                          | `thread-lanes`        |
| Errno                                          | `core/wasi/constants.ts`, `vfs/wasi/errno-map.ts`                                                            | `shim`, `fs-kernel`, `process`                                                                        | `/^[A-Z][a-z]+Errno$/`              | `retire-test-engines` |
| Memory groups                                  | `group/`                                                                                                     | `page`, `shim`, `link/**`                                                                             | `/^MemoryGroup(s\|Owner)$/`         |                       |
| Shared-memory ledger                           | `memory/reservations.ts`                                                                                     | `memory/**`, `page`, `group/**`, `thread/runtime-owner.ts`, `fs-kernel`                               | `/SharedMemoryLedger$/`             |                       |
| C sysroot and libc profile                     | `scripts/build-wasi-libc.sh`, `patches/wasi-libc/`                                                           |                                                                                                       |                                     |                       |
| Rust binding                                   | `../program-support/`, `../process-consumer/`                                                                |                                                                                                       |                                     | `shared-rust-binding` |

Rows with more than one owner split the concept today:

- Descriptor table: `core/descriptors.ts` owns the guest's slots; the close-on-exec bit of the
  filesystem kernel's descriptors lives in `vfs/kernel/ofd.ts`.
- Terminals: `proc/pty.ts` owns the endpoints; termios and line discipline live in
  `vfs/kernel/pty.ts` until `tty-owner`.
- Current directory: `proc/worker-client.ts` passes the launch value and libc keeps the guest's
  live value; `KernelProcessState.cwdRef` in `vfs/kernel/process-table.ts` resolves the filesystem
  kernel's own relative lookups. `kernel-descriptors` makes the filesystem context the one owner.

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
| Owner control messages | `proc/owner/service.ts` `OwnerControlMessage` | `browser/process-broker/**`, `proc/**` `ProcessOwnerHost.post`, `ProcessOwnerHost.send`                | `proc/owner/service.ts` `ProcessOwnerService.handle`                                                                                                                       |
| Owner page messages    | `proc/owner/service.ts` `OwnerPageMessage`    | `proc/owner/**` `OwnerPage.postMessage`                                                                | `browser/process-broker/**` `ProcessOwnerHost.message`                                                                                                                     |
| `runtime_proc` imports | `../../docs/host-abi.md` `runtime_proc`       | `patches/`, `../program-support/`, `../process-consumer/`, `../tar/`, `../coreutils/`, `../findutils/` | `proc/abi.ts`, `browser/worker.ts` `imports`, `processImports`                                                                                                             |
| `runtime_fs` imports   | `../../docs/host-abi.md` `runtime_fs`         | `patches/`, `../program-support/`, `../process-consumer/`, `../tar/`, `../coreutils/`, `../findutils/` | `core/wasi.ts`, `core/wasi/libc-profile.ts` `filesystem`, `installLibcProfile`                                                                                             |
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
