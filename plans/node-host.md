# Node host follow-ups

Status: Approved (2026-12-11), scheduled next after the Node WASI overlay removal.

Under Node, `createRuntime({ workers: nodeWorkers() })` runs the same filesystem kernel, process
owner and guest Workers as the browser, on `worker_threads`. The removed Node WASI overlay
(`proc/node-wasi.ts`) also let a guest reach real host directories through `node:wasi` preopens.
Until this lands, `nodeWorkers()` has no equivalent: its filesystem is memory storage only.

## Host directory mounts on Node

A Node runtime can mount a host directory at a guest path, so a program run by a Node embedder
reads and writes real files. bun-wasm's Node host needs it to give Bun's CLI the host's working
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
- **Platforms.** Linux first. Node's `fs` has no `openat`, so the backend resolves each name
  against a directory descriptor it holds, through `/proc/self/fd/<fd>/<name>` with
  `O_NOFOLLOW`. On every other platform a host mount fails with `ENOTSUP`, and the message names
  the platform.
- **macOS (decision slice).** Try Darwin's `O_NOFOLLOW_ANY` (macOS 11+) first: passed
  numerically to `fs.open`, it fails on a symlink anywhere in the path, so opens of paths joined
  from the root are safe against symlink swaps. The namespace calls (`mkdir`, `rename`, `unlink`,
  `link`, `symlink`) take no such flag; the slice measures and records that residual, or supplies
  a native `openat`-style helper. Otherwise macOS stays unsupported. A fallback that checks each
  path component with `lstat` and then uses the joined path is ruled out: a guest running two
  processes can replace a directory inside the mount with a symlink to outside between one
  process's check and its use, and escape the mount.
- **Owed by the host-directory driver.** The driver interface it needs (description hooks and
  `ContentRoot.reusable`) is in place; these land with the driver itself:
  - **Mid-read `ESTALE`.** A revision read can fail with `ESTALE` once the host changes the file.
    Exec retries the lookup and capture once and then fails the spawn with `ESTALE`; rooted
    `readFile` retries the capture once; archive export fails with `ESTALE`; conditional writes
    treat it as a version mismatch (`EAGAIN`); `RevisionReader` returns it and its docs say so.
    Tests drive each consumer with a driver that returns it.
  - **Concurrent execs of a non-reusable revision.** They do not join while compiling: each exec
    takes its own active-load reservation before reading, so four concurrent execs of one 60 MiB
    program exceed the 192 MiB budget and fail with `ENOMEM`, where a keyed revision joins one
    load. Join in-flight unkeyed compiles of the same capture, keyed by
    `fileIdentity\0contentVersion` only while the producer runs and never in the revision index,
    or wait for settlement instead of refusing. The exec-after-build benchmark gains a concurrent
    case.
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
