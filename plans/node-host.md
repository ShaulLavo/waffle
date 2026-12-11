# Node host follow-ups

Status: Approved (2026-12-11), scheduled next after the Node WASI overlay removal.

Under Node, `createRuntime({ workers: nodeWorkers() })` runs the same filesystem kernel, process
owner and guest Workers as the browser, on `worker_threads`. The removed Node WASI overlay
(`proc/node-wasi.ts`) also let a guest reach real host directories through `node:wasi` preopens.
Until this lands, `nodeWorkers()` has no equivalent: its filesystem is memory storage only.

## Host directory mounts on Node

Planned for Linux: a Node runtime mounts a host directory at a guest path, so a program run by a
Node embedder reads and writes real files. Today `main` has the read-only driver with no
production caller yet. bun-wasm's Node host needs it to give Bun's CLI the host's working
tree.

- **Shape.** A `node:fs` storage backend behind the VFS, owned by the kernel Worker beside memory,
  IndexedDB and OPFS. Each request is served in the kernel Worker, so permissions, descriptors,
  `/proc` and FIFOs stay one implementation. It is not a second descriptor path beside the
  kernel, as the overlay was.
- **Loading.** Node only and pay-for-use: the backend never enters a browser bundle and loads
  only when a runtime mounts a host directory.
- **Design first.** A design note covers containment inside the mount root (`..`, absolute
  symlinks, symlink and rename races, resolving one component at a time under the root),
  read-only mounts, non-goals, how descriptors, `stat` identity, locks and watches fit the
  kernel, the `nodeWorkers()` and `createRuntime` API, PR slices, and conformance. The existing VFS
  conformance suite runs against the new backend, plus escape tests.
- **Prior art.** Node's `node:wasi` preopens, Wasmtime's and WASIX's directory mapping, and the
  BrowserFS and ZenFS Node backends.
- **Platforms.** Linux first. Node's `fs` has no `openat`. The mount root opens once by the
  embedder's path; after that the held directory descriptor is the common boundary. A child-name
  lookup appends the name to the held parent, `/proc/self/fd/<fd>/<name>`: the child opens
  `O_PATH|O_NOFOLLOW`, and `lstat` and `readlink` use the same spelling. Listing opens the held
  directory itself through `/proc/self/fd/<fd>/`. A data open reopens the checked object through
  its own descriptor's magic link, never by name. On every other platform a host mount fails with
  `ENOTSUP`, and the message names the platform.
- **macOS (decided: stays unsupported, read-only mounts included).** Probes on macOS 27.2.1
  (APFS, Node 26 and Bun 1.4, three runs each) found no complete replacement for the Linux
  mechanism among the tested candidates and the public `fs` exports, promises and file handles:
  - `O_NOFOLLOW_ANY` (numeric `0x20000000`) refuses a symlink anywhere in an open's path. It
    covers opens only: `lstat`, `readlink` and the namespace calls still followed an intermediate
    symlink, and `opendir` followed a symlink named directly.
  - `/dev/fd/N` matches the held directory itself, but a child lookup through it fails `ENOENT`
    and listing it fails `ENOTDIR`, so it cannot stand in for `/proc/self/fd/N/name`.
  - `fcntl(F_GETPATH)` returns a path that goes stale once that path is renamed. The tested `fs`
    APIs expose no `openat` or other `*at` call. A native C `openat` on a held descriptor did find a
    child after its parent was renamed, and both runtimes called `renameatx_np` through FFI, so a
    native backend is the only route left (below).
  - `O_EVTONLY` is an event-notification flag. It still allowed data reads, and holding it let a
    nonblocking FIFO writer open, so it cannot give a side-effect-free type check for an
    arbitrary entry. `O_SEARCH` and `O_SYMLINK` help only for directories and symlinks.
  - APFS birth time is settable through `utimes`, so APFS must never count as a
    stable-birth-time filesystem.
  - `renameatx_np(RENAME_EXCL)` through `node:ffi` and `bun:ffi` refuses to replace a distinct
    existing destination. XNU still allows a case-only rename of the same entry on a
    case-insensitive filesystem. It fixes one operation only.

  Read-only mounts need the same guarantees. Listing and reading a symlink need a stable held
  parent, and a data open must reach the exact object whose type and mount were checked. A host
  rename can redirect a path rebuilt from names even when every component is still a directory.

  Reopen only with a descriptor-relative native backend behind `HostCalls`. It must check type
  and mount before every data open and then open that checked object without a second lookup by
  name. It must also prove a mount key on real Darwin mounts and keep blocking calls off the
  kernel thread. A fallback that checks each path component with `lstat` and then uses the joined
  path stays ruled out: a guest running two processes can swap a directory for an outside symlink
  between one process's check and its use.
- **Owed by the host-directory driver.** The kernel side it needs is in place: description
  hooks, `ContentRoot.reusable`, consumers that handle a revision read failing with `ESTALE`, and
  concurrent execs of one non-reusable revision sharing one load. These land with the driver:
  - **Exec after build.** The benchmark includes concurrent execs of one non-reusable program.
  - **Guest reads under a steady writer.** A guest `read` that finds its revision stale twice in
    a row before delivering a byte fails `EIO`. With `readPages` checking size and mtime around
    every read, a host process appending to a log every few milliseconds makes `tail -f` hit
    that within seconds, although an append never changes the bytes already read. Host fd
    reads must not reach `EIO` under a steady writer: either serve them through the
    description's read handle without revision validation, as native `read` does, or validate
    only that the byte range read is unchanged, so an append is not stale. The driver slice
    adds a test with a concurrent appender.
  - **Program bindings inside a host mount.** A binding keys on the embedder's host-write receipt
    and runs the registered program, never the file's bytes. If the host rewrites a bound file
    with the same size within the racy window, its identity and version do not change, so the
    exec runs the registered program instead of the host's new bytes. Either refuse
    `installPrograms` targets on host mounts or record this as an accepted residual.
  - **Opens that create.** An `O_CREAT` open awaits `openDescription` inside the engine's
    namespace mutation, so the driver's host I/O there holds the mutation chain; the benchmark
    includes `O_CREAT` opens. A refused admission after the open created the entry leaves the
    entry in place, and tests cover what the driver does with it.

## Unmount teardown

`VfsEngine.unmount` takes a mount out of the namespace inside the engine's mutation queue and
releases its driver after the queue moves on. Two gaps remain:

- **The final commit still runs inside the queue.** `beforeDriverRelease`, which the kernel Worker
  passes as the IndexedDB or OPFS store's last commit, runs inside the serialized mutation before
  the mount leaves the namespace. A commit that stalls in the browser's storage stalls every
  mutation on every filesystem in the engine. Move the commit after the namespace detach, with
  the mount fenced, or bound it and fail the unmount with the mount left in place.
- **Remounting a released driver.** The engine accepts a mount of a driver object whose release
  is pending or finished, and the new mount then serves calls on a driver that is tearing down or
  gone. No production path does this today. Refuse such a mount, and add a conformance test for
  a release that is pending and one that has finished.
