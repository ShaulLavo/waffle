# Plans

Working plans for the agents and people who build Waffle. These files are not user documentation. `AGENTS.md` sends agent lanes here for the owning plan, so the folder keeps its path. The public docs and the README do not link to it.

Live plans: `001-vfs-family.md` (approved, in progress) and `browser-runtime.md` (boundaries overview plus two merged admission repairs). A finished plan becomes an ADR in `docs/adr/`, a public doc, or gets deleted.

Threaded programs run on the default launcher, with browser CI coverage documented in
[Run the Runtime thread fixture](../docs/threads-runtime-runner.md).
[Toolchain research and prior-art references](wasi-threads-references.md) keeps the background
notes. Physical iPhone qualification remains follow-up work.

Approved (owner, 2026-11-02): [Guest graphics](guest-graphics.md), an overview of three plans that
let a WASI guest open a window and draw with WebGPU: [windows, input and a winit backend](guest-windows.md),
the [WebGPU bridge](gpu-bridge.md) and a [wgpu backend](wgpu-backend.md). It also records where
the guest Rust crates live (outside this repository) and what Horizon, the first consumer, needs.
The WebGPU bridge is active since 2026-11-06; its [implementation design](gpu-bridge-implementation.md)
holds the slices. Windows and the wgpu backend stay scheduled later.

Approved, preserved for later (owner, 2026-11-04): [Vite 8 in the playground](vite8-playground.md).

Approved, scheduled later (owner, 2026-11-16): [A live shell on the landing page](site-live-shell.md).

Approved, scheduled later: [Right-size shared-memory defaults](reservation-defaults-later.md), moved from `docs/` after the VFS kernel cutover.

Approved (2026-12-05): [Git stash follow-ups](git-stash.md), one fix PR each, compared with native Git.

Approved (2026-12-10, revised 2026-12-11): [FIFO and socket file types in uutils programs](uutils-fifo-filetype.md), so `ls -l`, `ls -F`, `find -type p` and `find -type s` see FIFOs and sockets.

Approved (2026-12-10, revised 2026-12-11): [FIFO ends across processes](fifo-ends-across-processes.md): exec, spawn and fork carry a FIFO end; `addopen` close-first, real-program tests and the browser runs remain.

Approved (2026-12-10): [Device mark on open descriptors](device-mark.md), so `fd_fdstat_get` reports devices as character devices from every thread and process, plus the `/dev/full` empty write and device `lseek`.

Approved (2026-12-11): [`/proc` entries that still differ from Linux](procfs-linux-gaps.md): `readlink` after the reap, `fd/N` mode and size, `exe` size, a zombie's `fd` listing, memory counters, writing `comm`, the controlling terminal, CPU times, thread counts, a fork child's start time, and the machine-wide files' memory, release, CPU count and CPU details.

Approved (2026-12-11): [Nested region groups in the outliner](outliner-region-groups.md), so a body whose frame has hundreds of values can still be cut under the outline limit.

[Shared libc follow-ups](shared-libc-followups.md): renaming the shared startup object (idea), and linking the process surface with the profile (approved 2026-12-11).

Approved, scheduled after the threads launcher: [Call-scoped description holds](call-scoped-description-holds.md), so a call keeps the description its descriptor named when another thread replaces it mid-call.

Approved, scheduled after the threads launcher: [Thread image Worker prewarm and kill latency](thread-worker-prewarm.md), measuring a thread create in browsers, keeping one loaded Worker ready for thread images, and profiling kill-to-exit of a threaded process.

Approved (2026-12-11): [Node host follow-ups](node-host.md), mounting a host directory into a Node runtime's filesystem as a kernel storage backend.

Approved, scheduled later: [Endpoint slot follow-ups](endpoint-slot-followups.md), a `DUP2` move
flag, a cheaper lane round trip and broker-registered pipe ids.

Approved, scheduled later (2026-12-11): [Toolchain path defaults](toolchain-path-defaults.md), replacing
the fixed wasi-sdk, wasmtime, wasm-opt and sccache paths with resolvers that name their variable.

Approved, ready: [Thread fixture proofs](thread-fixture-proofs.md), the working-directory,
attenuated-preopen and reserved-operand proofs the linked thread fixtures still owe, and the iOS
exit proof of a thread killed at its start.

Approved, scheduled later (owner, 2026-12-03): [Library adoption](library-adoption.md), terminal behavior from `line-discipline` and a disk image import and export tool. It also records the packet networking, Preview 2 and source-line ideas, and why `tcpip.js` was rejected.

Idea: [UDP over WebTransport datagrams](udp-over-webtransport.md), deferred until a real-time UDP program needs it.
