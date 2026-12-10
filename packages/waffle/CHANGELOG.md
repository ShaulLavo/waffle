# @waffle-os/runtime

## 0.0.179

### Patch Changes

- Filesystem contexts and task ids no longer stand in for each other. `exec_access` with an empty cwd resolves against the caller's filesystem context, a blocked `flock` waiter is cancelled only by its own owner's exit, and a public file handle locks as its own POSIX owner instead of sharing ownership with the task whose pid equals its context key; `F_GETLK` reports pid 0 for such a handle. `WorkerProcessBroker` takes a `filesystemContextKey(transport)` option for the first of these, and without it a relative `exec_access` with an empty cwd answers `ENOTSUP`. `FilesystemIdentity.pid`, which held the filesystem context key and never a process id, is renamed `contextKey`.
- An `open` with `O_CREAT` of a name ending in `/` fails with `EISDIR`, as on Linux, instead of `ENOTDIR`, `ENOENT` or opening the file behind a link. `symlink` and `link` onto a missing name ending in `/` fail with `ENOENT` instead of `ENOTDIR`. `link` looks its source up before its new name, as Linux does, so a missing source fails with `ENOENT` whatever the new name is.
- Programs can create POSIX FIFOs. The pinned wasi-libc is now `waffle-v0.4.9`, which sends `mkfifo` and `mknod(S_IFIFO)` to the new `runtime_fs.path_mkfifo(dirfd, path_ptr, path_len, mode) -> errno` import; a program that never calls `mkfifo` imports what it did before. A FIFO can be created, statted, listed, chmodded and unlinked, and gets `mode & 0777 & ~umask`. It stats as filetype 0 with the new extended-stat flag bit 3, lists as `DT_FIFO`, and the public `FileStat` and resolve kind is `"fifo"`. Opening a FIFO fails with `ENOTSUP` until FIFO open is implemented. Truncating a FIFO, socket or device by name fails with `EINVAL`, and `O_TRUNC` truncates only regular files. `mkdir`, `mkfifo`, `symlink` and the new name of `link` answer `EEXIST` for an existing entry named with a trailing slash, and an AF_UNIX `bind` to a path with a trailing slash fails with `ENOENT` instead of `ENOTDIR`, as on Linux.
- An open of `/dev/stdout`, `/dev/stderr`, `/dev/fd/N` or `/proc/self/fd/N` with `O_CREAT` opens the descriptor's file without creating anything, as on Linux, instead of failing with `EINVAL`, so a shell's `echo x > /dev/stderr` runs. `O_CREAT | O_EXCL` on these names returns `EEXIST`, and `O_TRUNC` empties a regular file behind the name and leaves a terminal, pipe or other stream alone. `O_CREAT | O_DIRECTORY` fails with `EINVAL` on every name before any lookup, as on Linux 6.4 and later, instead of opening an existing directory.
- An `open` with `O_TRUNC` that fails after opening the file, whether by name, as a reopen of a descriptor or in a staged namespace, keeps the calling process's POSIX record locks on the file, as on Linux, instead of releasing them all.
- A pipe a guest creates in a Worker is relayed to another of its process's lanes once the page has the pipe's attachment notice, even when the kernel asks for it first, so the first transfer through it no longer fails with `ENOTSUP` and an end closed in that window no longer reports its release as a fault. A pipe attached under one filesystem root is no longer served to a lane of another root.
- A process's other threads can read, seek and tell a synthetic `/etc` file that one thread opened, sharing its offset, and can write the runtime terminal one thread opened. The default launcher's fd 0 is now the runtime terminal stream, so another thread reads it as end of file, and writes to fd 0 behave like writes to fd 1: a blocking write returns the count accepted, a nonblocking one returns the accepted prefix or `EAGAIN`, and `POLLOUT` follows the writer's credit. A stream that only its own Worker can serve, such as an embedder's `WorkerExecutor.stdio`, still fails with `ENOTSUP` from another thread. As for a relayed pipe end, an exec or spawn that would carry a relayed synthetic file or terminal into the new program is refused with `ENOTSUP`.
- The browsers that `@waffle-os/runtime/testing/storage-runner` and `@waffle-os/runtime/testing/page-runner/playwright` launch get a session bus address that fails at once, so a busy desktop service can no longer stall a headless Firefox or WebKit launch for D-Bus's 25-second timeout.
- The pinned wasi-libc is now `waffle-v0.4.10`. `truncate` goes to the host by path through the new `runtime_fs.path_truncate(fd, path_ptr, path_len, size) -> errno` import, which follows a final symlink and answers as Linux's `truncate(2)` does: `EISDIR` for a directory, `EINVAL` for another non-regular file, then write permission, then `EFBIG` for a size the filesystem cannot hold. It keeps the caller's record locks on the file. `/dev/fd/N` and `/proc/self/fd/N` set the size of descriptor N's file, checked against the inode's permission, with no descriptor taken; a synthetic `/etc` file gives `EACCES`. `path_open_mode` accepts a write-intent bit (32) beside `O_NOCTTY` (16), and an existing directory opened for writing fails with `EISDIR`. An existing directory opened with `O_CREAT` and without `O_DIRECTORY` fails with `EISDIR`, or `EEXIST` with `O_EXCL`, instead of opening; both rules also apply when the directory is named as `/dev/fd/N`. Plain `path_open` still answers `EINVAL` for either private bit. A `FileSystem` implementation must now provide `truncateInode(handle, size)`, which sets the size of the regular file behind an open handle as `truncate(2)` of its `/proc/self/fd/N` name does, without opening a descriptor.

## 0.0.178

### Patch Changes

- Every stream a kernel-attached descriptor table binds (pipe ends, terminals, devices and default stdio) now has a kernel slot with its exact WASI grant, and a guest descriptor has the same number in every lane of a process and in the kernel. A lane meeting a descriptor that a sibling lane opened adopts it on first use, exec and spawn carry every descriptor the process holds, and a pipe end created in one Worker can be read, written and finally released from another Worker of the same process.
- Outbound network authority belongs to the process. `WorkerLaunchOptions.networkConnect` is replaced by `networkEgress: NetworkEgress`, shaped `{ connect?, datagram?, resolve? }` and exported from `@waffle-os/runtime/network` and `adapter/net`. Exec keeps the record, and a spawned or forked child gets the record of the image that spawned it. A socket's grant check and the page socket router no longer fail with `EBADF` while another thread republishes the descriptor's slot, for example to change `O_NONBLOCK`.
- The filesystem kernel no longer hands out process ids of its own. `F_GETLK`, `/proc` and `/proc/self` now report the pids the process owner assigns: `F_GETLK` reports the holding process's pid (0 for a context that runs for no process, such as an embedder identity, and -1 for OFD locks), `/proc` lists the live processes' pids with their parent as `PPid`, and `/proc/self` is `ENOENT` for a context that runs for no process. A record lock now belongs to the process and survives its exec on every exec route.
- `getitimer` and `timer_gettime` report 1 µs (or 1 ns) for an expired timer whose signal is not yet pending, as Linux does, instead of zero. A `FileSystem.resolve()` result whose `trailingSlash` is not exactly `true` or `false` is refused with `EINVAL`, and the unused `terminalDot` field is gone from the contract. `OperationImage` rows in `OperationDiagnostics` no longer have an `fsResolve` summary, which nothing had written since the filesystem kernel cutover; a row's `pipeReadWait` summary now reports only the `waiting` phase, the `signal-pending` and `process-stop` cancellations and the `poll-error` failure. The filesystem charges the shared buffers it creates for process identities to the page's shared-memory ledger, and admission no longer reserves 64 MiB of request-arena headroom.
- Programs resolve names the way they do on Linux. A kernel DNS forwarder at 127.0.0.1:53 passes each query to the asking process's `resolve` egress, and `/etc/hosts`, `/etc/resolv.conf` and `/etc/services` are served from one synthetic table unless the root holds a physical file at that path. `RuntimeNetwork.lookup` and the ring helper's `lookupStart` use the same order (IP literals, `/etc/hosts`, then DNS over the caller's egress), are asynchronous, accept a `signal`, and fail with `EAI_AGAIN` when the egress has no `resolve`. The kernel remembers which names a process's DNS answers gave each address, and numeric TCP connects and external UDP datagrams pass those names to the egress, so a relay can admit a peer by its granted name. The pinned wasi-libc is now `waffle-v0.4.5`, whose resolver lives in `waffle-sockets.o`; `abort()` now ends the process by `SIGABRT` after running an installed handler.
- Under Node, `nodeWorkers()` from `@waffle-os/runtime/adapter/node` runs the filesystem kernel, process owner, Preview 1 and notification Workers on `worker_threads` from the package's own Worker entries; pass it as `createRuntime({ workers })`. The package adds `node` export conditions for those Worker entries.
- Guest programs can open UDP sockets (`SOCK_DGRAM`). Datagrams between loopback addresses stay inside the runtime, and `runtime_net` gains `sendto` and `recvfrom`. A datagram to a non-loopback peer goes through the `datagram` member of the sending process's `NetworkEgress` record; without one, external UDP fails with `ENETUNREACH`. A thread asking for a UDP descriptor's type gets `SOCKET_DGRAM`, as the main thread does.

## 0.0.177

### Patch Changes

- The filesystem kernel holds each descriptor slot's exact WASI grant (rights base, inheriting rights and preopen name) and authorizes `path_open` against the directory slot's grant when the open commits. `fd_close` and `dup2` settle when the slot changes and reclaim the old description afterwards, so they no longer wait on another thread's direct-plane pin. Threads of one process all see the same grants. Custom filesystems passed as `WasiOptions.fs` (through `@waffle-os/runtime/adapter/worker` or `@waffle-os/runtime/adapter/node`) must update: `FileSystem.retain(handle, intent)` now returns the `FileHandle` the new reference owns, either `handle` or a new handle when the open needs its own description, instead of `void`, and `path_open` uses the returned handle.
- The kind and cell tables that guest JavaScript can reach in a Worker are frozen. A guest write, new key or delete on them now throws instead of changing what the runtime decides.
- A fault inside the process owner's doorbell loop now restarts the loop on a later task. A fault that repeated on every scan used to recurse until the stack overflowed.
- Under Node, `SharedFilesystem.dispose()` now settles. It could stay pending until the process exited, because the exit-lock grant that prompts the kernel's exit proof never arrives there; a host `terminate()` that returns a promise, as Node's `worker_threads` does, now prompts that check when it settles.
- The pinned wasi-libc is now `waffle-v0.4.2`, and one tag names both the `wasm32-wasip1` and `wasm32-wasip1-threads` sysroots. The exec functions now live only in the opt-in `waffle-process.o`, so `libc.a` no longer references an undefined `execve`, and `libc.a` now provides musl's netdb functions such as `getprotobyname`. Programs such as CPython link against the Waffle sysroot again.
- `ProcessService.workerMemory()` keeps a stopped Worker's row until its exit proof releases the Worker's shared-memory reservations, so a missing row reliably means the reservation was released.
- Disposing the runtime from a `launching` trace observer now cancels that launch: the launcher is never called. Before, the launch could continue after disposal. A `launching` event now marks the launch attempt rather than adapter entry.

## 0.0.176

### Patch Changes

- 82727bf: `waffleHostInterface` is now 6. Guests check executable access with the synchronous `runtime_proc.exec_access(path_ptr, path_len, cwd_ptr, cwd_len) -> i32` import, which replaces `access_start`, `access_take`, `access_cancel` and poll kind 5. Program families and guests built for an earlier interface must be rebuilt for this runtime.
- 7f7477f: A startup that `workspaceOwnership.signal` abandons now always fails `filesystem.ready()` with the signal's reason. A memory filesystem's `ready()` could resolve instead, because its kernel answered before the abandoned startup settled.
- 056c706: Disposing a runtime no longer waits forever on a filesystem kernel that stops answering. Disposal first ends the kernel's workspace lock waits, a startup's included, its file lock waits, its watch reads and an undecided takeover consent, then any guest still waiting on a pipe, terminal or socket; from then on a kernel that answers nothing for `filesystem.shutdownTimeoutMs` (default 10,000 ms) while a request waits on it, including requests already in flight, is stopped, and so is one that cannot be sent that first request. Waits on guest code never count. The page is freed once the kernel Worker stopped, and `dispose()` rejects with a `VfsOwnerLostError` saying writes the kernel had not synced may be lost. A kernel that cannot be stopped is reported with that loss, and the page stays reserved. The same deadline retries the stop of a runtime construction that failed after its filesystem started. `shutdownTimeoutMs` and `releaseTimeoutMs` now reject `null` and delays above 2,147,483,647 ms with `EINVAL`.
- f6d95b6: Spawning is fast again in Safari and other WebKit browsers. A guest now writes its spawn request into its own shared request area and rings the process owner's doorbell, instead of sending a message. On iPhone 17 Pro simulator Safari, a spawn without inherited descriptors takes about 0.8 ms, against 0.7 ms before the process-owner Worker. On Linux x86-64 WebKit, the message-based request had added about 2.4 ms to each spawn.

## 0.0.175

### Patch Changes

- 59e46f7: `runtime.dispose()` after a startup that an already-aborted `workspaceOwnership.signal` abandoned now resolves instead of rejecting with `EBADF`.
- 69d0ea9: A running runtime now returns each process's filesystem lane once nothing can reach it: when its Worker physically stops, when the process-owner Worker reports its image dropped, or when a page-hosted command's filesystem work settles. Before, every spawn, exec or `runtime.run` charged lanes that came back only through a `FinalizationRegistry` callback, so a bounded `sharedMemory` budget could shrink with each process until spawns were refused. Memory group members still keep their lanes until the group's exit proof.
- d54f968: Disposing a runtime now returns at once the shared-memory charges whose backing is provably unmapped: filesystem lanes and request arenas that went only to the runtime's own Workers, idle or retired groups whose every member proved its exit, and admission headroom. Before, they stayed charged until a `FinalizationRegistry` callback ran, and ECMAScript never promises one will. On a bounded `sharedMemory` declaration, a runtime disposed and created again could find its budget still full and refuse new allocations. Control buffers, pipe registries, buffers handed out beyond the runtime, each group buffer `MemoryGroupHandle.buffer()` returned, a group with a member that never proved its exit, and everything after the filesystem's Workers failed to stop, at disposal or at startup, keep their charges. A native allocation refusal still lowers the page cap while backing awaits collection, counting that backing, so its bytes come back below the cap once collected.
- dfc0844: Preserve raw bytes in startup mount paths so they do not collide with UTF-8 names.
- 84446b2: A Vite build of an app that uses the runtime now contains no raw TypeScript files. The default OPFS I/O Worker, which a page starts when it passes no filesystem Worker of its own, is now its own JavaScript Worker entry; before, a production build pointed it at a copied `fs-worker.ts` that the browser could not run. `VfsWorkerHostClient.create()` and `open()` now require `worker` and no longer take `workerUrl`; their unused default kernel Worker URL is gone, and so is `opfsIoWorkerUrl`.
- 3e915a4: Known issue: on WebKit (Safari), spawning a child is slower than in 0.0.174, by about 1.5–2.5 ms with no inherited descriptors and more when a VFS file is inherited, because spawn requests now reach the process owner through a Worker message routed via the page. A shared request area with an `Atomics.waitAsync` doorbell, which brings spawn latency back to within about 0.1 ms of 0.0.174, is in progress for the next release.
  
  Spawning now runs in a dedicated process-owner Worker instead of a transaction inside the guest. A guest that is killed or stopped partway through a spawn, or whose filesystem Worker dies, no longer leaves a half-created child or a held pipe end behind.
- fff1475: Attached iOS Safari sessions allow 60 seconds for WebDriverIO requests so the first navigation can complete after a cold boot. Set `native.connectionRetryTimeout` in the framework host options to override the timeout in milliseconds. The retry count stays at zero.
- 2278e45: Browser workspace removal, including the background sweep that finishes interrupted removals, no longer deletes a volume whose IndexedDB control record names a newer schema. It fails with `UNSUPPORTED_FORMAT` before changing anything and leaves the tombstone for a build that can read the volume.
- a79dfd3: Reject invalid disk mount paths before opening workspace storage.
- 30b6548: Worker processes now finish correctly when their parent reaps and collects them mid-exit. `WorkerProcessClient.exit` takes a typed `{ kind: "exited" | "signaled", code }` request, validates it, and returns the outcome that won. It shares one completion path with `defaultSignal`. While the incarnation's observation is live, a collected process returns its selected outcome instead of throwing "process incarnation was collected". It never adopts a successor's exit from a recycled slot. The `revokeProcess` hook again receives the client's own transport, adapter data included, and a hook failure no longer suppresses the exit notice.
- bc7c3c3: Browser workspaces now finish a removal that a closed page left queued: the next `list()` or `create()` deletes the workspace's database in the background, skipping any workspace another owner still holds. A workspace catalog store's `listRecords()` now returns `{ records, pendingRemovals }` from one read.

### Known issues

- On WebKit (Safari), a page that uses IndexedDB-backed workspaces can occasionally crash its WebContent process while disposing a second workspace in the same page. The crash comes from the browser engine, happens intermittently under heavy CPU load, and is being investigated.

## 0.0.174

### Patch Changes

- b23ddfa: Keep filesystem forks and runtime host transports working after an embedding application replaces browser globals such as `MessageChannel`.
- e3fc537: Large directory lookups and recursive file listings now arrive in smaller messages and still return the complete listing. If the filesystem worker cannot send a reply, the request rejects with an error.
- 9b2f7b0: The browser runner checks for the bundled Firefox executable before starting a non-persistent launch. A missing installation now reports the install command without leaving a temporary profile in the caller's directory.
- 2fa6bc5: The Playwright page runner waits for pending launches and removes browser profiles and artifacts after shutdown is confirmed. If a launch hangs or the runner cannot confirm process exit within the cleanup deadline, it reports unconfirmed cleanup and retains the scratch directory for the supervisor.
- 355dca0: Page-runner cleanup now deletes the IndexedDB database created by a named filesystem. When reporting an allocation directly, pass the physical `waffle-diskfs-${prefix}-${run}` name to match `ownedDatabase(prefix)`. Host-driven cases still receive the logical filesystem name from `host.allocateDatabase(prefix)`.
- 6fe58f7: Finish an in-flight pipe slot reservation before stopping its Worker so surviving writers receive the hangup when the last reader exits.
- `mounts.list()` shows an unmount's removal even when the disk close afterwards fails, and clears the page's mount table once owner loss or worker failure is latched (#882).
- a1c2d39: Require the Worker bootstrap claim when decoding inherited filesystem identities, virtual machine-ID files, and tagged outcome diagnostics.
- Workspace catalog rows can hold a small app-defined JSON object (up to 4 KiB, optionally conditional on the version the caller read), so a landing page can list workspaces with their titles or icons without mounting a disk (#808).
- `workspaces.list({ liveness: true })` and `inspect()` with the same option report `openElsewhere`: whether another page, tab or runtime has the workspace open (#810).
- The page that owns a workspace is asked before another tab takes it over. `workspaceOwnership.onReleaseRequest` and `releaseTimeoutMs` (and the same options on `workspaces.open`) let it save its work and answer `"release"` or `"decline"`; a decline, a failed checkpoint or a timeout keeps the workspace and reports `busy` with reason `"declined"` (#811).

## 0.0.173

### Patch Changes

- 3217c6b: diskfs now reclaims space automatically. A writable volume collects garbage once its storage has grown past the live data by a share of that data. It collects during quiet periods, or immediately when writes never pause, so workspace storage follows what the workspace holds instead of growing with every byte ever written.
- f516642: Match the virtual `/etc/machine-id` using the exact path bytes, including through symlinks.
- 1c9d1b1: A program with many filesystem watches open, such as a dev server watching a large project, now collects changes with one kernel call per saved file instead of one call per open watch. With 1,500 directory watches and three saved files, `watch_next` used to make 1,500 kernel calls; it now makes one.
- 253536e: Page filesystem methods now keep every file name exactly. A name that starts with U+FEFF, or holds bytes that are not valid UTF-8, used to lose that detail on its way to the page, so `link` and `﻿link` (or raw `0xff` and a literal `�`) showed up under one key in `lookup()` and `listFiles()`, and a lookup of that key could return the other file. Invalid bytes now appear as escapes `\uDC80` to `\uDCFF`, the same spelling the WASI layer uses, and any listed name can be passed back to `lookup()`, `readFile()`, `move()` or `remove()`. Recursive `remove()` of a directory holding such a name no longer fails. Ordinary UTF-8 names are unchanged.
- 17306a8: On WebKit, opening a workspace right after another tab closes it now retries OPFS lock errors for up to one second, while the closing tab's sync handles are released. After that second, a lock error fails on the first attempt instead of being retried.
- 3e939e8: `lookup()` on a directory now gives each listed child its own modification and change time. Before, every child reported the directory's times, so a listing and a direct `lookup()` of the same file could disagree.
- c22c5ca: Preparing from source no longer hangs for five minutes when the registry stops sending the pinned network translator: the stalled download is dropped after about ten seconds and retried. An explicit `BUN_CONFIG_HTTP_IDLE_TIMEOUT` still applies.

## 0.0.172

### Patch Changes

- 77ffda8: Export the VFS error, durability and stat types. The root and `./workspaces` entries now export `Errno`, `VfsErrnoError` and `ErrnoCode`, plus every type their filesystem and workspaces signatures name. `RootedFilesystem.stat` returns the new `VfsPathStat` export; the root `PathStat` still describes `runtime.filesystem.stat`.
- 3d1d633: Fix guest Workers that Firefox never finished terminating when a process ended right after start, for example on Ctrl+C. The broker now terminates a guest Worker that has not claimed its bootstrap before it closes the other end of any port the guest was given (filesystem lane, notification relay, network, graphics). A shared claim word decides by one compare-and-swap whether the Worker starts or is retired. Every runtime-owned capability record the bootstrap carries holds that word, including the nested filesystem identity, the pipe registry, inherited pipe and pty tokens and the outcome, and every reader of one claims it first, so custom workers claim automatically and a running guest is never terminated early. Revoking a reaped filesystem identity no longer undoes the reap, so stopping a crashed guest that left a filesystem section open no longer hangs. Firefox otherwise leaves a Worker that handles a port whose peer already closed waiting forever to entangle. Revoking a Preview 1 network now stops serving requests, and its port closes when the launch is disposed.

## 0.0.171

### Patch Changes

- a62ca50: Cancel hung IndexedDB/OPFS disk opens on runtime disposal, restore `/dev/stdin`/`/dev/stdout`/`/dev/stderr` and `/proc/self/fd/N` descriptor reopening across mounted `devfs`/`procfs`, and enforce file read and directory search modes in page-side `readFile`.

## 0.0.170

### Patch Changes

- 5c2ca76: Complete Phase 5 of the Waffle VFS architecture cutover and bound browser workspace IndexedDB deletion:
  
  - Route the browser runtime, WASI Preview 1 adapter, thread service, Unix domain socket scopes, cooperative takeover, and standalone `@waffle-os/runtime/workspaces` API through the single kernel-worker VFS (`packages/waffle/vfs/`) and remove the legacy `fs/` and `search/` implementations.
  - Bound `indexedDB.deleteDatabase` in `@waffle-os/runtime/workspaces` (`workspaces.remove(id, { timeoutMs })` and `BrowserWorkspacesOptions.deleteTimeoutMs`, default 1000 ms). When Firefox holds a closed page's IndexedDB connection after releasing its Web Lock, `workspaces.remove` returns `{ status: "queued", settled }` once `onblocked` fires or the bound elapses while keeping the exclusive workspace lock held and the workspace tombstoned until native deletion completes.
  - Fix strict DOM consumer typechecking (`Uint8Array<ArrayBuffer>` for `crypto.getRandomValues` in `vfs/devfs.ts` and `vfs/diskfs/public-ops.ts`), handle `SharedArrayBuffer`-backed `/dev/urandom` reads safely, and widen `tsconfig.dom-consumer.json` to cover all public runtime and VFS entry points.

## 0.0.169

### Patch Changes

- 648338e: Breaking pipe-layout change: the host and every bundled worker must use the same `@waffle-os/runtime` version. The pipe header grows from 40 to 48 bytes and now carries a layout version at byte 44. Attaching a pipe buffer from another layout, or one with too few bytes, throws an error that names both layouts. Runtime builds before this one cannot detect a newer buffer and may misread it, for example as a hung-up pipe, so bump the host and any prebundled worker together.
  
  Coordinated pin bumps: bash-web (bump, rebuild and publish its prebundled `./worker`), then bun-wasm (Waffle and bash-web together), and sprockt (move both runtime pins, `@waffle-os/runtime` and the `waffle` alias, together and rebuild the bash-web and Bun workers it bundles from source).
  
  Relay pipes no longer report bytes twice. The relay brackets every move of bytes between a writer ring, its staged chunk and a delivery ring with a generation word. A reader whose readiness scan finds a move in progress waits on that word until the move ends, then scans again, so every scan returns a consistent count. If the supervisor dies inside a move, disposing the pipe releases a waiting reader with the closed endpoint's readiness. A reader that drained its delivery and polls for EOF now waits for hangup instead of seeing POLLIN with nothing to read, and a zero-timeout poll that overlaps a delivery still reports the bytes a read returns.

## 0.0.168

### Patch Changes

- 697e16f: Allow `scope: "indexeddb"` on `openIdleWorkspace` and `deleteWorkspace` so IndexedDB-only fast-mode callers work cleanly in browser contexts without OPFS (such as WebKitGTK / Safari Private Browsing).

## 0.0.167

### Patch Changes

- 705fe30: Classify directories opened via Node WASI `path_open` without `O_DIRECTORY` using `fd_fdstat_get` so `DescriptorTable` records them as `directory` rather than `file`.

## 0.0.166

### Patch Changes

- b7b159c: Declare `"sideEffects"` in `@waffle-os/runtime`'s `package.json` (listing only worker/script entrypoints) so bundlers tree-shake unused process-service modules from the v4 `@waffle-os/runtime/adapter/host` and `@waffle-os/runtime/adapter/worker` barrels, preserving pay-for-use loading for downstream consumers.

## 0.0.165

### Patch Changes

- 234f572: Fix broken type re-exports in `@waffle-os/runtime/preview` (`PreviewRequestOptions`, `PreviewHostDispatcher`, `PreviewHostInput`), restore `"safe"` on `RuntimeOptions["filesystem"]["mode"]` to match `VfsMode`, and include `adapter/`, `preview/`, and `workspaces.ts` in Waffle's TypeScript checks.

## 0.0.164

### Patch Changes

- 9bd0e3e: Surface `appliedVersion` on `writeFileDurable` checkpoint failure (keeping `OWNER_LOST` `undefined`), expose stable `nodeId` on `RootedPathStat`, add `requireDir` and `noCreateInSymlink` guards on workspace-rooted mutations, and allow confined absolute symlink targets across all rooted operations including both sides of `move`.

## 0.0.163

### Patch Changes

- 0773312: Recover process activation after clean startup program rollback while fencing dirty uninstall/rollback
  failures, make program collection registration linear in family size, add bounded
  `runtime.filesystem.readFile(path, { maxBytes })` across memory, persistent, and attached-tab routes,
  and remove `proc/intrinsics` wrappers from strictly page-only runtime modules.

## 0.0.162

### Patch Changes

- e6eb36b: Wait for npm to serve the host-interface-4 runtime and relay archives before creating their GitHub releases.

## 0.0.161

### Patch Changes

- 9e0fd5b: Adopt host interface 4 and the scoped runtime exports. Waffle supplies browser workers by
  default and provides a Vite plugin for worker bundling and cross-origin isolation. Applications
  can use rooted filesystem operations, durable save receipts, rooted watches, idle workspace
  recovery, and runtime-owned listener snapshots.

## 0.0.160

### Patch Changes

- Add guarded cooperative opens that validate the original path before confirming a declared logical descriptor alias. Cooperative guests reopen the retained endpoint through its descriptor, with root and source rights enforced. The standard Preview 1 open contract remains compatible.

## 0.0.159

### Patch Changes

- Restore ordinary `wasi-libc` opens of regular-file aliases such as `/dev/fd/N` and `/proc/self/fd/N`. The reopened descriptor has a fresh offset and receives requested mode-mutation rights only when the source descriptor holds those rights. Root preopen and inode access checks still apply. Explicit `runtime_proc.fd_reopen` returns `ENOTCAPABLE` when the source descriptor lacks a requested mode right.

## 0.0.158

### Patch Changes

- Browser `runtime_fs.path_permissions_get` accepts `LOOKUPFLAGS_SYMLINK_FOLLOW` in bit 0, aligning with `path_filestat_get` and Rust `WasiAbi::stat` in BashWeb. Bit 0 follows a final symbolic link. Passing zero leaves a final symbolic link unfollowed unless the path ends in `/`, which requires a directory. Other flag bits return `ENOTSUP`.

  - Browser `path_open`, `fd_fdstat_set_flags`, and `runtime_proc.fd_reopen` reject unsupported `DSYNC`, `RSYNC`, and `SYNC` flags with `ENOTSUP` before changing files or descriptors. Explicit `fd_sync` and `fd_datasync` continue to invoke the backend barrier.
  - The Node WASI adapter accepts `DSYNC` and `SYNC` at open when the corresponding native flags are available. It rejects `RSYNC`, unavailable flags, and attempts to change synchronous flags on an open descriptor. It reports tracked WASI flags so a guest can update other descriptor flags.
  - Browser `runtime_fs.path_filestat_set_mode` and `runtime_fs.fd_filestat_set_mode` change regular-file and directory mode bits and update the inode's `ctime`, including across hard links or through a retained unlinked descriptor. Separate descriptor rights gate each operation and regular-file reopen preserves the source descriptor's mode-right restrictions.
  - Inode metadata, persistent storage, and workspace archives support mode masks `0777` for regular files and `01777` for directories. Creation and saved-metadata defaults remain `0600` and `0700`. Owner bits govern effective read, write, and directory-search access, and the program registry continues to govern executable admission.

## 0.0.157

### Patch Changes

- 2f1bdf9: Add existing-only IndexedDB opens, advisory file locks, guest pseudoterminals, virtual `/etc/machine-id`, public `filesystem.stat`, and browser transport and multi-tab fixes.
  
  - `IndexedDBStorage.open` and `IndexedDBStorage.openCommitted` accept `createIfMissing: false` to open an existing database without creating a new one. If the database is absent, Waffle aborts the upgrade transaction while holding the maintenance lock, waits for cleanup before releasing the lock, and rejects with `IndexedDBStorageMissingError` without allocating epoch 1.
  - `runtime_fs.fd_flock` and `runtime_fs.fd_lock` add inode-keyed advisory file locks for open-file-description whole-file locks, POSIX process-scoped byte-range locks, and Linux OFD byte-range locks.
  - `runtime_proc.pty_open`, `runtime_proc.pty_resize`, and `runtime_proc.pty_size` let guests open bidirectional pseudoterminal pairs, update shared geometry with an atomic resize sequence, and read back `[cols, rows, seq]`.
  - Guests can read a stable, read-only 33-byte virtual `/etc/machine-id` derived from the workspace UUID or set with `machineId` on filesystem or WASI options, and pages can read it from `runtime.filesystem.machineId`.
  - `runtime.filesystem.stat` returns single-path `PathStat` metadata without reading file bytes or listing directory children, and the package exports `PathStat` and `StatOptions`. Failed `SharedFilesystem` mutations no longer replay their errors onto later `drain()` calls because each mutation promise owns its own rejection.
  - `SharedFilesystem` caps concurrent host async requests at 256, one quarter of the 1,024-request transport quota, and queues extra callers in FIFO order so bursts do not exhaust the quota or block overflow `take` follow-ups.
  - Multi-tab Host and Peer handling renews a lapsed Host lease on Peer reads, writes, `statPath`, `flush`, and `chunk-get` instead of failing with `ECANCELED`. Terminal Host failures cancel the background checkpoint timer and stop stale `ok: true` Peer replies, and runtime disposal finishes cleanly after shared-host ownership loss.
  - `PreviewRouter` adds `close()`, tracks and closes open socket tunnels on unregister, server replacement, or peer close, and sends liveness pings configured with `socketPingIntervalMs` and `socketMissedPings` to drop silent tunnels.

## 0.0.156

### Patch Changes

- 5b04bb4: `PersistentBackend` now detects sequential cold descriptor scans and fetches a page-aligned 1 MiB readahead window (bounded to half the cold-read cache budget and clamped to EOF) into `ColdReadCache` in one storage read, reducing storage round trips when sequentially reading large cold files while keeping the 64 KiB transport page size unchanged.
- b329a95: Guests can check a list of candidate paths in one filesystem request with the new `runtime_fs.path_probe` import, which returns the first one that names a regular file or a directory. Module resolvers use it instead of one stat round trip per candidate.

## 0.0.155

### Patch Changes

- b9cf302: `IndexedDBStorage` now tracks recovery payload roots in O(1) via `PayloadSizes` instead of rescanning the entire tree, both bases, and every journal on every commit, runs payload chunk SHA-256 digests with bounded concurrency without copying owned single-chunk buffers a third time, clones persistence batches directly instead of calling `structuredClone` over `upserts`, and writes new payload keys directly after the epoch check without per-key `data.get` lookups.
- 2f96081: A persistent workspace under load no longer fails filesystem calls with `ECANCELED` ("host lease expired") during a large write burst such as `bun install`. The Host's lease check no longer waits for the workspace's own IndexedDB checkpoint to finish, and a call whose lease lapses between two checks renews it instead of failing.
- 03b4fec: Add bounded batched `watchDrain` and `runtime_fs.watch_next` with O(1) watch readiness tracking so guests with many open watches drain only ready subscriptions without per-watch polling round trips.

## 0.0.154

### Patch Changes

- b24d6b2: `PersistentBackend` now reconciles dirty-admission debt after a commit even when concurrent writes arrived while storage was persisting, maintains namespace metadata bytes incrementally in O(1), and skips idle background checkpoint ticks when nothing changed. Cold package installs no longer accumulate stale dirty debt across completed checkpoints and stall in `waitForDirtyCapacity`.
- 444fd2e: A filesystem client no longer sends a discard message for a reply the service keeps nothing for: an inline reply to stat, create, write, append, grow, resize, setTimes, setMode, read or readlink. Resolves, stages, walks, watches, workspace reads and overflowing replies are still discarded at once, as before. Requests also omit an absent publication admission, so the service decodes them on the plain JSON path.
- 18e9436: Listing the registered files of a shared filesystem no longer walks the whole 32,767-slot identity table each time. Persistent checkpoints and clean-cache eviction use that list, and it now comes from a per-state index checked against the table's registered-slot count.
- 8bd8e78: Filesystem requests no longer wake every connection's revocation watcher. Revocation, reap and transport failure now also bump a second word in the shared signal, and the fs worker's per-session watchers and the clients' revocation monitors wait on that word alone. A package install's fs worker used to take about five extra tasks per request just to re-check revocation.
- b15d5db: The filesystem service no longer rescans every transient capability after each request. A scan runs only when the set is over its bound, when something was unlinked since the last scan, or while an unlinked capability is still referenced. Unlinked files are still collected as soon as their last reference goes.
- 423ec71: The first read of a file from a saved IndexedDB workspace takes one transaction instead of one for the manifest plus one per 64 KiB chunk, and looking up a stored file's size no longer scans the whole file tree. Every chunk is still checked against its stored SHA-256 checksum before any byte is returned.
- e6f8031: Reopening a saved IndexedDB workspace reads every stored file's manifest in one request instead of one transaction per file. A 17,000-file workspace now opens in about 0.4 to 0.7 s instead of 2 to 5 s in Chromium, Firefox and WebKit.
- b30cf56: A persistent workspace no longer fails running filesystem calls with `ECANCELED` ("host lease expired") when its lease renewal timer runs late behind a long task. The Host renews the lease and retries the call. A call still fails when another tab has taken over, the Host is stepping down, or the workspace is closing.
- 2954b6f: A page now runs one notification relay Worker for all its processes instead of one per process, and the relay waits on filesystem, network and process words only while a process is blocked in a notification wait. A process that never blocks there, such as Bun on the Browser engine, starts no blocking-wait Workers and costs the relay nothing. Filesystem revocation and reap now advance the watch word as well as notifying it.
- 07e624e: Guests can ask for a canonical path in one filesystem request with the new `runtime_fs.path_realpath` import, instead of one `path_readlink` per path component.
- 2522750: `PreviewServer.request()` takes an optional `{ signal }`. Aborting it closes the guest server's connection for that one request, and the sink hears nothing more.

## 0.0.153

### Patch Changes

- b1b3746: `startCommand` now gives the command pipes for the standard descriptors it provides, as a captured command gets on Unix, so `isatty` is false and programs do not colour their captured output. Pass `terminal: true` to present them as a terminal instead.

## 0.0.152

### Patch Changes

- 7f79856: Multi-tab `flush()` and descriptor `sync()` now enforce strict barrier ordering on both Host and Peer tabs: barriers wait for earlier in-flight writes (including cold file hydration, dirty-capacity retries, chunked uploads, and failover queues) and hold later Host or Peer writes behind active barriers. Cancelled cold writes and chunked uploads abort before committing and release staged Host upload buffers via settlement-tracked aborts, and `FilesystemService` retains descriptor `sync()` targets until the barrier settles so an immediate `release()` cannot invalidate a queued sync.
- 665ec3f: `activated()` no longer hangs in WebKit when two pages register the same service worker at once. A worker already in the registration's active slot now counts as activated; only an installing or waiting worker is awaited.

## 0.0.151

### Patch Changes

- 9434640: Processes can now check whether another process or job exists without sending a signal, like POSIX `kill(pid, 0)`. `runtime_proc.kill(pid, 0)` checks an execution handle, `runtime_proc.kill_job(job, 0)` checks a job, and the new `runtime_proc.probe_process(pid)` checks a logical PID. Each returns `0` when the caller can signal the target or fails with `EPERM` when the target exists in the same root outside the caller's control. Missing targets and targets in another root fail with `ESRCH`. Exited processes still exist until collected. Probes wake nothing and change no state.

## 0.0.150

### Patch Changes

- 41cbd84: Support regular-file reads, writes, appends, and worker error diagnostics on `MultiTabBackend` when direct shared-memory file I/O is disabled, keeping shared file offsets atomic across signals, cancellation, and host failover. Also prevent unrelated filesystem wakeups from delaying or outliving `poll` deadlines, fix multi-buffer reads with empty leading iovecs, and expand file-descriptor conformance coverage across all storage backends.

## 0.0.149

### Patch Changes

- b20308c: Add `startCommand` options to run cooperative compiled guest modules, such as Bun, with `programs: "guest"` and to stop the remaining process tree when the first process exits with `onLeaderExit: "stop"`. Both options preserve the existing behavior by default.

## 0.0.148

### Patch Changes

- c0cc42a: Add multi-tab shared persistent filesystem support via `whenBusy: "attach"`. Multiple same-origin tabs can attach to, read, write, and watch the same live IndexedDB or OPFS workspace with automatic host election, failover, and cross-tab `fs.watch` propagation.

## 0.0.147

### Patch Changes

- 89049f7: Pipelines between programs no longer move one write every 4 ms: the page's pipe relay yields with a message-channel task instead of a clamped zero-delay timer. Guests that poll for signals between work steps no longer pay for two full scans of the signal table when nothing is pending.
- 492d6bf: Small writes and package installs run faster. Repeat reads of unchanged stored files can use an in-memory cache, and the client keeps path lookups cached through large builds. The npm package no longer includes tests, and the pipe registry reserves less memory. Opt-in Wasm trap diagnostics can annotate trap frames with function names.
- 26bb243: Symbolic links with absolute targets now work when a process's `/` is the filesystem root: the target is followed from `/`, `..` climbs above the starting directory and stops at `/`, and more than 40 links in one lookup fail with `ELOOP`.
- 15658cc: Keep thread, terminal and GPU waits and filesystem teardown moving on WebKit, which can lose the wake for an `Atomics.waitAsync`.

## 0.0.146

### Patch Changes

- 4e70af9: Expose startup markers for runtime initialization.
