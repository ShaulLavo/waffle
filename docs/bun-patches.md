# Waffle source provenance

Waffle owns the reusable browser runtime extracted from bun-wasm. This ledger records copied or adapted implementation that ships in this repository; Bun engine, guest and application adapter provenance remains in bun-wasm. The low-level socket adapter is now Waffle-owned.

Licensing model: the Waffle runtime is MIT. Program packages carry their own licences. Each `package.json` names the licences of the package's own sources and the upstream program it builds; the program release replaces that field with the full closure of the shipped files, linked libraries included. GPL programs, `@waffle-os/git` (GPL-2.0-only, adapted from Git) and `@waffle-os/diffutils` (GNU diffutils, GPL-3.0-or-later), are separate programs that Waffle runs as processes. The runtime never imports their source. `packages/git/scripts/git-notice.ts` generates `packages/git/NOTICE` from the Git rows below and the sections they link to.

| Source                                                                                                                                                   | Class                 | Revision and local change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools/rust-sdk/{std,library}.patch` | Adaptation | [Rust Unix standard library](#rust-unix-standard-library) for Waffle commands. |
| `tools/rust-sdk/libc.patch` | Adaptation | [Rust libc bindings](#rust-libc-bindings) for the installed Waffle C ABI, including terminal attributes. |
| `tools/rust-sdk/` build scripts and probes | Original adapter | Stage a private compiler and check C and Rust on the same Workers. |
| `vfs/kernel/proc-load.ts` | Original adapter | Uses the Linux load-average equation and rounding. See [Process load](#process-load). |
| `testing/page-runner/continuity-lock-diagnostic.ts`                                                                                                      | Original adapter      | Waffle page-only Web Locks diagnostic. No upstream implementation copied. See [Page continuity lock observation](#page-continuity-lock-observation).                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `testing/page-runner/{inspector-plist,inspector-stream,safari-observer,inspector-endpoint,inspector-endpoint-receipt,browser-observation,host-drive}.ts` | Original adapter      | Original owned-page diagnostic codec and protocol-reference adapters. See [Native page observation sources](#native-page-observation-sources).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `testing/page-runner/{console-observation,safari-console,playwright-observer}.ts`                                                                        | Original adapter      | Original ordinary-page console verdict and browser event adapters. See [Ordinary page console observation](#ordinary-page-console-observation).                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `core/`, `proc/`, `interrupt/`                                                                                                                           | Original adapter      | Browser/WASI runtime services developed in bun-wasm through the frozen extraction revision. The current tree is TypeScript source; `dist/` is generated during `prepare` and is never tracked.                                                                                                                                                                                                                                                                                                                                                                                    |
| `vfs/`                                                                                                                                                   | Original adapter      | VFS engine, drivers, worker transport, and WASI adapter are original Waffle code. No upstream implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `proc/pipes.ts`                                                                                                                                          | Original adapter      | Waffle at `1722b65e81b1b37d3931d9fc1e078ee33d8b4b8d`; counted slot incarnations, append writer reuse and fenced relay-reader recovery. No external upstream implementation copied. See [Pipe slot lifetimes](#pipe-slot-lifetimes).                                                                                                                                                                                                                                                                                                                                               |
| `browser/net/`                                                                                                                                           | Original adapter      | Generic ring, HTTP framing, fetch and host transport, including the runtime-scoped loopback namespace and per-helper socket ownership. Fetch and listener policy are injected by the consumer; Bun install/cache policy is not part of Waffle.                                                                                                                                                                                                                                                                                                                                    |
| `browser/process-broker.ts`, `browser/worker.ts`                                                                                                         | Original adapter      | Generic process admission, typed startup outcomes, descriptor transport, worker bootstrap and lifecycle fences. Guest engines and native slots remain application-owned.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `browser/preview1-{network-types,network,socket}.ts`, socket sections of `core/{wasi,descriptors}.ts`                                                    | Original adapter      | Launch-only Preview 1 sockets built on Waffle's N1 connector at `ad4afb4eb2a374a841dbfbcf7136e4c8399e63e6`. No upstream implementation copied. See [Preview 1 launch socket adapter](#preview-1-launch-socket-adapter).                                                                                                                                                                                                                                                                                                                                                           |
| `group/`, memory-group sections of `browser/{process-broker,worker}.ts`, `proc/abi.ts`, `link/{group,metadata,plan}.ts`                                  | Original adapter      | Memory groups, written for Engines J1 on Waffle `63ddc5d`, 2026-10-29: page-side group owner, cumulative member-page limits, fresh-growth clearing, member and group pins, `runtime_shm` imports, FUTEX watches and PIE member images. No upstream source copied. See [Memory group sources](#memory-group-sources).                                                                                                                                                                                                                                                              |
| `tests/fixtures/memory-group-member.c`                                                                                                                   | Adaptation            | The Engines shared-memory design prototype `member.c` (original Engines code, 2026-10-29, not published elsewhere). Its statics, data relocation, function-pointer table, stack probe, heap churn and atomics are kept; its heap now grows through `runtime_shm.group_grow` and a page-driven command loop, including group-pin conversion, replaces the Node host script.                                                                                                                                                                                                        |
| `proc/worker-broker.ts`, `proc/filesystem-codec.ts`, `browser/process-broker.ts`                                                                         | Original adapter      | Queued PID/directory ownership, acquired directory/slot/PID lifetimes, metadata-independent token discard and retained rejection fences, based on Waffle `15ba700`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Inode permission query and enforcement                                                                                                                   | Original adapter      | The VFS permission implementation and WASI query are original Waffle code. No upstream source copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `core/memory-views.ts`                                                                                                                                   | Original adapter      | Resizable-memory view helpers with exported TypeScript types; emitted JavaScript retains the runtime ABI's exact view identity.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `waffle-computer/wasi-libc` (`waffle` branch, `preopen-scan`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                               | Adaptation            | The `__wasilibc_populate_preopens` scan is adapted from wasi-libc `libc-bottom-half/sources/preopens.c` at revision `2e6fb9d8ee0c` (the wasi-sdk 34 source). When `fd_prestat_get` returns `BADF`, the change probes `fd_fdstat_get` so open inherited descriptors are skipped while the first truly empty descriptor still ends the scan.                                                                                                                                                                                                                                         |
| `waffle-computer/wasi-libc` (`waffle` branch, `command-cwd-startup`; pinned by `packages/waffle/scripts/wasi-libc.json`)                                        | Adaptation            | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,crt/crt1-command.c,sources/chdir.c}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and adds original Waffle startup units `crt/waffle-command-cwd.c` and `sources/__waffle_command_cwd_default.c`. Runs `runtime_proc.cwd` startup before constructors for opted-in Preview 1 commands without affecting stock-WASI guests or reactors. See [WASI Preview 1 command cwd startup](#wasi-preview-1-command-cwd-startup).                                                                                |
| `waffle-computer/wasi-libc` (`waffle` branch, `process-descriptors`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/fcntl/fcntl.c,cloudlibc/src/libc/fcntl/openat.c,headers/public/__header_fcntl.h}` and its vendored musl `libc-top-half/{CMakeLists.txt,musl/include/unistd.h,musl/include/signal.h,musl/include/sys/wait.h}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle units `sources/waffle-process.c`, `sources/__waffle_process_default.c`, `headers/private/wasi/waffle_process.h` and `headers/private/wasi/waffle_open.h`. Gives opted-in Preview 1 commands `__waffle_fill_stdio`, `pipe`, `dup2`, close-on-exec, `wait`, `waitpid`, `waitid`, and `posix_spawn` startup receipts (`observeStart`/`release_start_status`) over `runtime_proc` while stock-WASI guests keep upstream behaviour. See [WASI Preview 1 process surface](#wasi-preview-1-process-surface). |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `<signal.h>`, `<unistd.h>`, `bits/signal.h`, `__typedef_sigset_t.h`, `src/include/signal.h`, `locale_impl.h`, `psignal.c`, `sigaddset.c`, `sigdelset.c`, `sigfillset.c`, libc CMake lists | Adaptation | Adapts wasi-libc `libc-top-half/musl/{include/{signal.h,unistd.h},arch/wasm32/bits/signal.h,src/include/signal.h,src/internal/locale_impl.h,src/signal/{psignal,sigaddset,sigdelset,sigfillset}.c}`, `libc-bottom-half/headers/public/__typedef_sigset_t.h` and the `libc-bottom-half`, `libc-bottom-half/signal` and `libc-top-half` CMake lists at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0). Defines `SIG_IGN` and `SIG_ERR` as constant handler values in `<signal.h>`. Declares the POSIX signal calls (including `sigsuspend` and `pause`) without `_WASI_EMULATED_SIGNAL`, uses musl's `sigset_t`, and builds musl's signal sources into `libc.a`, with the set helpers reserving only signals 32 and 33. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `libc-bottom-half/sources/abort.c`, `cloudlibc/src/libc/{unistd/write.c,sys/uio/writev.c}` | Adaptation | wasi-libc `sources/abort.c` at `2e6fb9d8ee0c`, which only traps, now first calls a weak `__waffle_abort` hook (the original `waffle-abort.c` adapter below); `write`/`writev` invoke weak `__waffle_fork_check_pipe_landing(EPIPE)` on broken-pipe writes in Phase 1 fork child mode. Host imports own all signal handler dispatch; `read`/`readv`/`ioctl` keep upstream behaviour with zero C-side dispatch hooks. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `signals`): `libc-bottom-half/sources/{waffle-abort.c,waffle-signal-ops.c,waffle-signal-dispatch.c,waffle-signal.c}`, `libc-bottom-half/headers/private/wasi/waffle_signal_modes.h`, `libc-bottom-half/signal/empty.c`, `libc-bottom-half/crt/waffle-command-cwd.c` | Original adapter | Split archive members over `runtime_proc.{signal,signal_mask,signal_pending,claim_signal,sigsuspend}`: `waffle-abort.c` (`__waffle_abort`: `RAISE` then `ABORT`), the shared `RP_SIGNAL_*` mode header, `waffle-signal-ops.c` (`pthread_sigmask`, `sigpending`, `raise`, `sigsuspend`, `pause`), `waffle-signal-dispatch.c` (exported `__waffle_signal_dispatch() -> i32` pulled only when `sigaction`/`signal` is linked), and `waffle-signal.c` (linearizable `sigaction` table under `sigaction_lock` + critical-section guards, `claim_signal` prelude, `SA_RESETHAND`/`SA_SIGINFO`/`SA_RESTART`/`SA_NOCLD*`, deferred socket buffer cleanup hooks), plus the empty `libwasi-emulated-signal.a` and command-startup abort anchor. No upstream implementation copied. See [POSIX signals in the shared libc](#posix-signals-in-the-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-wiring`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/fcntl/{fcntl.c,openat.c}}` and its vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{grp.h,time.h,unistd.h},musl/src/misc/syslog.c,musl/src/time/__tz.c}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle units `sources/waffle_group.c`, `sources/waffle_chown.c`, `sources/flock.c`, `sources/__waffle_locks_default.c`, `sources/waffle-locks.c` and `headers/private/wasi/waffle_locks.h`. Accepts Linux's access mode 0 as read, routes `fcntl` record locks and `flock` to Waffle's kernel through the opt-in `waffle-locks.o`, and gives Preview 1 programs `paths.h`, `syslog.h`, `tzset`, a minimal `grp.h` lookup stub, and `chown`-family declarations that fail with `ENOSYS`. See [WASI Preview 1 POSIX wiring](#wasi-preview-1-posix-wiring). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-modes`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half` stat, access (`faccessat.c`), open, mkdir and command-startup sources and musl `include/{stdlib.h,sys/stat.h,unistd.h}` and `src/temp/{__randname,mkdtemp,mkostemps,mktemp}.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), compiles musl's unmodified `src/temp` sources and installs its unmodified `pwd.h`, and adds original Waffle units for the profile hooks, umask, chmod and the virtual principal. See [Shared libc file modes](#shared-libc-file-modes). |
| `waffle-computer/wasi-libc` (`waffle` branch, `kernel-cwd`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{crt/waffle-command-cwd.c,headers/private/wasi/waffle_posix.h,sources/{chdir.c,getcwd.c,posix.c}}` and musl `libc-top-half/musl/include/unistd.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0). Exposes `fchdir`, routes `chdir`, `fchdir`, `getcwd`, and `posix.c` relative lookups (when a `/` preopen is present) through `AT_FDCWD` to Waffle's inode-pinned kernel working directory via weak `runtime_fs` profile hooks, keeps public `__wasilibc_find_relpath(_alloc)` returning real preopen descriptors (`>= 0`), and preserves scoped-preopen and stock Preview 1 fallbacks. See [Kernel working directory in shared libc](#kernel-working-directory-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `process-groups`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts musl `include/{signal.h,unistd.h}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) to declare `killpg`, `getpgrp`, `getpgid`, `setpgid`, `setsid` and `getsid`, and extends original Waffle unit `libc-bottom-half/sources/waffle-process.c` with group `kill`, `killpg`, and process-group/session wrappers over `runtime_proc`. See [Shared libc process groups](#shared-libc-process-groups). |
| `waffle-computer/wasi-libc` (`waffle` branch, `tty`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/{fcntl/openat.c,sys/ioctl/ioctl.c},headers/public/{__header_fcntl.h,__header_sys_ioctl.h}}` and vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{pty.h,stdlib.h,unistd.h}}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), builds unmodified musl `src/termios` and `ctermid.c` units, installs unmodified musl `termios.h`, `sys/termios.h` and `bits/termios.h`, and adds original Waffle units `sources/waffle-tty.c`, `sources/waffle-tty-hooks.c` and `headers/private/wasi/waffle_tty.h`. See [Shared libc TTY and PTY support](#shared-libc-tty-and-pty-support). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-spawn-exec`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc and vendored musl files under `libc-top-half/{CMakeLists.txt,musl/include/{spawn.h,unistd.h},musl/src/process/{fdop.h,execv.c}}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), compiles musl's `posix_spawnattr_*`, `posix_spawn_file_actions_*`, `execl`, `execle`, `execlp` and `execv` sources plus an original `posix_spawn_file_actions_addclosefrom.c` into `libc.a`, and links the original Waffle source `libc-bottom-half/sources/waffle-process.c` into `waffle-process.o` for `posix_spawn`, `posix_spawnp`, `__waffle_spawnp_with_path`, `execve` and `execvp` over `runtime_proc`. See [POSIX spawn and exec in shared libc](#posix-spawn-and-exec-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `fork-profile`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/stdlib/_Exit.c}` and vendored musl `libc-top-half/musl/include/unistd.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), extends original Waffle `sources/waffle-process.c` (`execve`, child-mode `kill`), and adds original Waffle units `headers/private/wasi/waffle_fork.h` and `sources/waffle-fork.c` (`waffle-fork.o`). Provides the opt-in `-D_WAFFLE_FORK_PROFILE` `fork()` macro and Phase 1 child-mode landing over `runtime_proc.{fork_begin,fork_exit,fork_restore}` without adding imports to non-fork builds. See [Opt-in fork profile in shared libc](#opt-in-fork-profile-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `sockets`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,headers/public/{__header_sys_socket.h,__struct_sockaddr_storage.h,__struct_sockaddr_un.h},cloudlibc/src/libc/sys/socket/{getsockopt,recv,send,shutdown}.c,sources/accept-wasip1.c}` and vendored musl `libc-top-half/musl/include/sys/socket.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle units `sources/__waffle_sockets_default.c` and `sources/waffle-sockets.c` (`waffle-sockets.o`, compiled with `-ffunction-sections`). Exposes POSIX socket declarations, 108-byte `sockaddr_un.sun_path`, 128-byte `sockaddr_storage`, and opt-in `runtime_net.*` wrappers while stock links keep weak defaults and zero `runtime_net` imports. See [POSIX sockets in shared libc](#posix-sockets-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `posix-net-timers`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,cloudlibc/src/libc/{time/clock_nanosleep.c,unistd/sleep.c}}` and vendored musl `libc-top-half/{CMakeLists.txt,musl/include/{netdb.h,signal.h,sys/time.h,time.h,unistd.h}}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), builds unmodified musl `src/network/{gai_strerror,hstrerror}.c`, and adds original Waffle units `sources/waffle-timers.c` and `sources/waffle_netdb_stubs.c` (plus `SI_TIMER` metadata in `waffle-signal.c` and weak `__waffle_clock_nanosleep_hook` in `waffle-process.c`). Exposes `<netdb.h>`, `EAI_SYSTEM`/`NO_RECOVERY` resolver stubs, real `alarm`/`getitimer`/`setitimer`/`timer_*` over `runtime_proc`, and opt-in interruptible `clock_nanosleep`/`nanosleep`/`sleep`/`usleep` while stock WASI links keep zero `runtime_proc` imports. See [POSIX resolver and timer stubs in shared libc](#posix-resolver-and-timer-stubs-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.5`: UDP sockets and the musl resolver in `waffle-sockets.o`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts musl 1.2.6 `libc-top-half/musl/src/network/{freeaddrinfo,getnameinfo,lookup_ipliteral,lookup_name,res_msend}.c`, `musl/include/netdb.h`, `musl/src/include/errno.h`, wasi-libc `libc-bottom-half/headers/public/__header_sys_socket.h` and both `CMakeLists.txt` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, compiles 29 unmodified-or-ported musl resolver sources into a relocatable `waffle-sockets.o`, and adds original `sources/waffle_h_errno.c` and `musl/src/include/netdb.h`. CPython (`packages/python`) is the first program package that links it. See [UDP sockets and the musl resolver in waffle-sockets.o](#udp-sockets-and-the-musl-resolver-in-waffle-socketso). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: spawn scheduler flags and the `pthread_atfork` walk; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts musl `libc-top-half/musl/include/spawn.h`, `musl/src/process/posix_spawnattr_setflags.c` and `musl/src/thread/wasi-threads/pthread_atfork.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and changes original Waffle `sources/waffle-process.c`. `<spawn.h>` defines the scheduler flags only with their calls, which it hides, and the `pthread_atfork` passes walk a fork-local cursor. See [Spawn scheduler flags and the pthread_atfork walk](#spawn-scheduler-flags-and-the-pthread_atfork-walk). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: continuation `fork()` in `waffle-continuation-fork.o`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/CMakeLists.txt`, `libc-top-half/CMakeLists.txt` and musl `musl/include/unistd.h`, `musl/src/internal/libc.h` and `musl/src/thread/wasi-threads/pthread_atfork.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), and adds original Waffle `sources/waffle-continuation-fork.c`. Builds `pthread_atfork` into `libc.a` and installs the opt-in continuation `fork()` object. See [Continuation fork in shared libc](#continuation-fork-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.9`: `mkfifo` and `mknod`; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/{CMakeLists.txt,sources/at_fdcwd.c,sources/posix.c}` and musl `musl/include/sys/stat.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0), extends original Waffle `crt/waffle-command-cwd.c` and `headers/private/wasi/waffle_posix.h`, and adds original Waffle `sources/waffle_mkfifo.c`. Creates FIFOs over `runtime_fs.path_mkfifo`, and `mknod` of type 0 or `S_IFREG` creates a regular file. See [FIFO creation in shared libc](#fifo-creation-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.8`: empty pathnames; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/sources/{chdir.c,preopens.c}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) so an empty pathname fails `ENOENT`. See [Empty pathnames in shared libc](#empty-pathnames-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.10`: `truncate` by path; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/sources/{posix.c,truncate.c}` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `crt/waffle-command-cwd.c` and `headers/private/wasi/waffle_posix.h`. `truncate` sets the size over `runtime_fs.path_truncate` without opening the file. See [Truncate and write intent in shared libc](#truncate-and-write-intent-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, system information) | Adaptation | Adapts musl `src/conf/sysconf.c` and `src/misc/uname.c` at wasi-libc `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` to query the kernel. See [System information in shared libc](#system-information-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.10`: open write intent; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `headers/private/wasi/waffle_posix.h`. An open for writing tells the host through `runtime_fs.path_open_mode`, which refuses a directory with `EISDIR`. See [Truncate and write intent in shared libc](#truncate-and-write-intent-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.11`: device numbers; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `crt/waffle-command-cwd.c` and `headers/private/wasi/waffle_posix.h`. `stat` reports a character device's `st_rdev` from the 96-byte extended filestat. See [Device numbers in shared libc](#device-numbers-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.12`: readdir types; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts cloudlibc `libc-bottom-half/cloudlibc/src/libc/dirent/readdir.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0). `readdir` reports a socket as `DT_SOCK` and stats an entry of unknown type, so a FIFO reads `DT_FIFO`; a failed stat returns the entry as `DT_UNKNOWN` with `errno` restored. See [Readdir types in shared libc](#readdir-types-in-shared-libc). |
| `waffle-computer/wasi-libc` (`waffle-v0.4.14`, vectored and positional writes) | Adaptation | Cloudlibc `sys/uio/writev.c`, `sys/uio/pwritev.c` and `unistd/pwrite.c` at `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` preserve Linux empty writes and error ordering. See [Vectored and positional writes](#vectored-and-positional-writes). |
| `waffle-computer/wasi-libc` (`waffle` branch, `waffle-v0.4.14`: poll state; pinned by `packages/waffle/scripts/wasi-libc.json`) | Adaptation | Adapts wasi-libc `libc-bottom-half/sources/ppoll.c` and cloudlibc `libc-bottom-half/cloudlibc/src/libc/sys/select/pselect.c` at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (wasi-sdk 34.0) and extends original Waffle `headers/private/wasi/waffle_posix.h`. `poll` reports the Linux poll state Waffle marks on each fd event, and `select` counts a hangup or an error as Linux's `select` does. See [Poll state in shared libc](#poll-state-in-shared-libc). |
| `tools/wasi-command-startup-inventory.ts`                                                                                                                | Original adapter      | Waffle build-route and linked-admission inventory and source/binary verifier for shared Preview 1 command-cwd startup. No upstream code copied. See [WASI Preview 1 command cwd startup](#wasi-preview-1-command-cwd-startup).                                                                                                                                                                                                                                                                                                                                                    |
| `network/src/{lib,queue,native}.rs`, `network/tests/`                                                                                                    | Adaptation            | bun-wasm PR116 `crates/bunwasm-host/src/net/{tcp,mod}.rs` at `4a734933901f5ff4c403925d1589afc2a4ce2e71`; retain dual-stack bind, fallback, byte queue, graceful output drain, FIN completion and input discard; replace native threads with bounded progress turns and interruptible Unix wait-many.                                                                                                                                                                                                                                                                              |
| `network/src/{abi,module,virtual_net}.rs`, `browser/net/module.ts`                                                                                       | Original adapter      | Waffle binary ABI, virtual-only namespace, explicit loader and per-runtime module ownership. No Bun API facade copied.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `browser/net/network.buffer.js` (generated, ignored)                                                                                                     | Generated derivation  | Binaryen `src/wasm2js.h` and `src/tools/wasm2js.cpp` at `version_132`, npm `binaryen@132.0.0`. Generated runtime helpers, Apache-2.0. Local changes add only attribution/input header and factory export. See [Binaryen runtime helpers](#binaryen-runtime-helpers).                                                                                                                                                                                                                                                                                                              |
| `tools/licenses/`                                                                                                                                        | License copy          | Exact upstream MIT license texts for fluent-langneg 0.13.1, intl_pluralrules 7.0.2, base64-simd and vsimd 0.8.0, and blake2b_simd 1.0.5, omitted from their registry archives. Source commits and SHA-256 records accompany the texts.                                                                                                                                                                                                                                                                                                                                            |
| `packages/findutils/vendor/uutils-xargs/src/lib.rs`                                                                                                      | Adaptation            | uutils/findutils `src/xargs/mod.rs` at `505421d4e03586efeb7b9c55adf057599e192e0a`; links Waffle's shared `waffle-command-cwd.o` startup object (with per-program `runtime_proc.cwd` bootstrap removed), original Waffle process-consumer adapter, owned EOF stdin pipe, child status mapping, empty byte-delimited items and explicit unsupported-mode checks. See [Xargs explicit-command adapter](#xargs-explicit-command-adapter).                                                                                                                                             |
| `packages/findutils/vendor/uutils-find/{Cargo.toml,wasi.patch,src/lib.rs,src/find/mod.rs,src/find/matchers/{mod,entry,printf,type_matcher}.rs}` | Adaptation            | uutils/findutils 0.11.0 `Cargo.toml`, `src/lib.rs`, `src/find/mod.rs`, `src/find/matchers/mod.rs`, `src/find/matchers/entry.rs`, `src/find/matchers/printf.rs`, and `src/find/matchers/type_matcher.rs` at `505421d4e03586efeb7b9c55adf057599e192e0a`, MIT. Find-only vendoring, shared `waffle-command-cwd.o` startup (with per-program `PWD` chdir removed from `src/bin/find.rs`), `-files0-from` error handling, WASI-only parser rejection of execution, user, group, and mount-type predicates before matching, and WASI FIFO, socket and device types from libc `stat`. See [Find WASI adaptation](#find-wasi-adaptation). |
| `packages/ripgrep/patches/ripgrep-wasi.patch`, `packages/ripgrep/scripts/`                                                                               | Adaptation            | BurntSushi/ripgrep at `6892bc2b7efe5909cbbeec8f757ed2c4c76b1d30` (MIT OR Unlicense). The WASI patch checks stdin with `fstat`, rejects mmap and subprocess flags, and supplies directory entries for the parallel walker. Only the threaded gate enables the `wasi-threads` feature. The packaged command keeps its single-thread check. Build scripts and tests are original Waffle adapters. |
| `packages/coreutils/crates/date/`                                                                                                                        | Original adapter      | Calls unchanged uutils/coreutils `src/uu/date` and `src/uucore` at `07763857f6b9a547742a994b58aef0ccd036198b`. Isolated entry, shared `waffle-command-cwd.o` startup, and rejection of clock setting before upstream execution. See [External date entry](#external-date-entry).                                                                                                                                                                                                                                                                                                  |
| `packages/coreutils/crates/echo/`                                                                                                                        | Original adapter      | Calls unchanged uutils/coreutils `src/uu/echo` at `07763857f6b9a547742a994b58aef0ccd036198b`; isolated entry, shared `waffle-command-cwd.o` startup, and actual WASI write-failure observation, without flag/output logic.                                                                                                                                                                                                                                                                                                                                                        |
| `tools/program-locales/patch.ts`                                                                                                                         | Adaptation            | Transforms only the hash-pinned uutils/coreutils `src/uucore/build.rs` at `dc1efd89948a9ca4c78c3a4b9a6ac891019a8c69` and `07763857f6b9a547742a994b58aef0ccd036198b`. Retains target aliases and replaces catalog discovery with explicit English inputs.                                                                                                                                                                                                                                                                                                                          |
| `tools/program-locales/{prepare,selection,rustc-wrapper,build}.ts`, `generate.rs`                                                                        | Original adapter      | Build-source selection, isolated producer identity, compiler pass-through, transaction lock, catalog generation and receipts. No runtime or command implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `packages/diffutils/patches/gnu-wasi.patch`                                                                                                              | Adaptation            | GNU diffutils 3.12 release sources; bounded WASI changes disable unsupported process, signal, timezone and locale recovery APIs. See [GNU diffutils](#gnu-diffutils).                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/git/scripts/patch-git-source.ts`                                                                                                               | Adaptation            | isomorphic-git 1.44.5 at `dea0848b332e60945e3b588adbb368fe7daca110` (MIT), hash-verified npm source. Bounded hunks fix racy index stats and unmerged-entry refresh, merge-conflict labels and index completion, binary bytes in `abortMerge`, refuse tree, index and ref names that are not valid UTF-8, keep checkout out of untracked directories it cannot change and out of submodule work trees, keep Git metadata out of the work-tree walker in `src/models/GitWalkerFs.js` and, following Git v2.56.0's `treat_directory` (`a018953688f1b10bddf91bff8747068f5f4746a4`, GPL-2.0), list a repository nested in the work tree as one untracked entry when a command lists untracked entries, walking only what HEAD has inside it, share the tree parser's reserved-name rule with index and work-tree paths, pass the resolved gitdir to `statusMatrix`'s ignore check, write the index through `index.lock`, read loose refs with one symbolic-link-aware reader, read, list and rewrite `packed-refs` with one byte-level reader following `refs/packed-backend.c`, stop `isDescendent` at the shallow boundary, read pack indexes with native `load_idx`'s checks, skipping one it refuses and refusing a version 1 index, make forced checkout, symbolic-link writes, `core.autocrlf` and unsupported index entries behave as native Git or refuse cleanly, keep a read commit's object bytes for `log --format`, return a conflicted merge's result tree, and remove the same-stage entries a new index entry conflicts with as a file or directory when its caller asks native Git's replace. See [isomorphic-git source patch](#isomorphic-git-source-patch).                                                                                                                                                                         |
| `packages/git/src/git-index.ts`  | Adaptation | isomorphic-git 1.44.5 at `dea0848b332e60945e3b588adbb368fe7daca110` (MIT): `readBlob` and the blob write in `storeBlobs` carry over `addToIndex` from `src/commands/add.js`. The staging scheduler and the single index write are original Waffle code. See [isomorphic-git add staging](#isomorphic-git-add-staging). `gitlink` follows Git v2.56.0's `index_path` instead; see the next row. |
| `packages/git/src/git-nested.ts`, and the nested-repository handling in `packages/git/src/git-index.ts` (`gitlink`), `packages/git/src/git-command.ts`, `packages/git/src/git-stash.ts` and `packages/git/src/git-context.ts` | Adaptation | Git v2.56.0 at `a018953688f1b10bddf91bff8747068f5f4746a4` (GPL-2.0): `is_nonbare_repository_dir`, `read_gitfile_gently`, `is_git_directory`, `validate_headref` and `get_common_dir_noenv` (`setup.c`), `treat_directory`, `do_match_pathspec` and `index_name_is_other` (`dir.c`), `repo_resolve_gitlink_ref` (`refs.c`) with `parse_loose_ref_contents` and `files_ref_path` (`refs/files-backend.c`), `index_path` (`object-file.c`) and `check_embedded_repo` (`builtin/add.c`). Rewritten in TypeScript. See [Native Git nested repositories](#native-git-nested-repositories). |
| `packages/git/src/git-refs.ts`                                                                                                                           | Adaptation            | Git v2.56.0 at `a018953688f1b10bddf91bff8747068f5f4746a4` (GPL-2.0): the six `ref_rev_parse_rules` lookup rules in `refs.c:620-628`, with `dwim_ref` and `get_oid` behaviour. Rewritten in TypeScript over isomorphic-git reads. See [Native Git ref lookup](#native-git-ref-lookup). |
| `packages/git/src/git-ref-clean.ts` | Adaptation | Git v2.56.0 at `a018953688f1b10bddf91bff8747068f5f4746a4` (GPL-2.0): rewrites each component as `sanitize_refname_component` and `check_refname_component` (`refs.c`) do, then trims the final `.` and leading `-` Git refuses, so every suggestion passes `git check-ref-format --allow-onelevel`. It replaces clean-git-ref (Apache-2.0) in the patched isomorphic-git and adapts none of its code. `packages/git/src/git-crc32.ts` replaces crc-32 (Apache-2.0) with a standard table-driven CRC-32, and `packages/git/src/git-path.ts` replaces the `path.join` isomorphic-git copies from ZenFS (LGPL-3.0-or-later) with a POSIX `join`; both are original code. |
| `packages/git/src/git-merge.ts`, `packages/git/src/git-history.ts`, `packages/git/src/git-stash.ts` (merge, commit, checkout and switch state) | Adaptation | Git v2.56.0 at `a018953688f1b10bddf91bff8747068f5f4746a4` (GPL-2.0): `remove_merge_branch_state` and `remove_branch_state` (`branch.c`), `sequencer_post_commit_cleanup`, `have_finished_the_last_pick`, `sequencer_get_last_command` and `apply_save_autostash_oid` (`sequencer.c`), `write_merge_state` (`builtin/merge.c`), the post-commit cleanup in `builtin/commit.c`, `wt_status_get_state` (`wt-status.c`), `die_if_some_operation_in_progress` (`builtin/checkout.c`) and `error_resolve_conflict` (`advice.c`). Rewritten in TypeScript; messages copied. See [Native Git merge state](#native-git-merge-state). |
| `packages/git/src/git-convert.ts`, `packages/git/src/git-wildmatch.ts`, `packages/git/src/git-worktree.ts`                                                                                     | Adaptation            | Git v2.56.0 at `a018953688f1b10bddf91bff8747068f5f4746a4` (GPL-2.0): `convert.c` `convert_attrs`, `crlf_to_git`, `has_crlf_in_index`, `gather_stats`, `convert_is_binary` and `check_global_conv_flags_eol`, `attr.c` attribute parsing, precedence and macros, `wildmatch.c` over bytes, and `symlinks.c` and `builtin/clean.c` empty-directory removal. Rewritten in TypeScript. See [Native Git line endings and work-tree cleanup](#native-git-line-endings-and-work-tree-cleanup). |
| `packages/git/src/git-log-format.ts` | Adaptation | Git v2.56.0 at `a018953688f1b10bddf91bff8747068f5f4746a4` (GPL-2.0): `pretty.c` `get_commit_format`, `find_commit_format_recursive`, `git_pretty_formats_config`, `pp_header`, `parse_commit_header`, `format_subject` and `get_one_line`, `revision.c`'s layout options and `repo_logmsg_reencode`'s encoding rules. Rewritten in TypeScript. See [Native Git log layouts](#native-git-log-layouts). |
| `packages/coreutils/src/bin/nl.rs`, `packages/coreutils/src/bin/nl_bre/`                                                                                 | Original adapter      | Calls unchanged uutils/coreutils `src/uu/nl` and `src/uucore` at `07763857f6b9a547742a994b58aef0ccd036198b`. Links shared `waffle-command-cwd.o` startup and translates bounded common BRE styles into upstream's byte regex grammar; no command algorithm copied. See [External nl entry](#external-nl-entry).                                                                                                                                                                                                                                                                   |
| `packages/coreutils/crates/checksums/`                                                                                                                   | Original adapter      | Calls uutils/coreutils checksum packages, `checksum_common` and `uucore` at `07763857f6b9a547742a994b58aef0ccd036198b` through an owned, receipt-sealed dependency patch for selected WASI I/O and escaped checksum records. Isolated workspace, pinned lockfile, and shared `waffle-command-cwd.o` startup; no hashing algorithm copied. See [Checksum entries](#checksum-entries).                                                                                                                                                                                              |
| `packages/coreutils/crates/utilities/`                                                                                                                   | Adaptation            | Builds `cat`, `head`, `mkdir`, `seq`, `tail`, and `dd` from uutils/coreutils 0.13.0 at `07763857f6b9a547742a994b58aef0ccd036198b`, MIT. `patches/wasi-utilities.patch` adapts `uu_cat`, `uu_dd`, `uu_head`, `uu_mkdir`, and `uu_tail` for WASI descriptors, seekable stdin, and pre-checked directory modes while keeping `uu_seq` and `uucore` unchanged; `dd` links the `wasm32-wasip1-threads` sysroot. Thin entries, `stdio.rs`, build scripts, and tests are original Waffle adapters using shared `waffle-command-cwd.o`. See [Upstream coreutils utilities](#upstream-coreutils-utilities).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/coreutils/vendor/uutils-env/{Cargo.toml,wasi.patch,src/env.rs,src/wasi_support.rs}`                                                            | Adaptation            | uutils/coreutils 0.13.0 `src/uu/env` at `07763857f6b9a547742a994b58aef0ccd036198b`, MIT. Keeps upstream parser, `-S` splitting, environment edits, and `-C` chdir; `wasi.patch` rejects unsupported signal options with status `125`, enables `-a`/`--argv0`, and delegates child execution to `src/wasi_support.rs` (`waffle_process_consumer`) using `std::env::current_dir()` initialized by shared `waffle-command-cwd.o`. See [Upstream uutils env](#upstream-uutils-env).                                                                                                   |
| `packages/coreutils/vendor/uutils-ls/{Cargo.toml,wasi.patch,src/colors.rs,src/display.rs,src/ls.rs,src/wasi_mode.rs}` | Adaptation            | uutils/coreutils 0.13.0 `src/uu/ls` at `07763857f6b9a547742a994b58aef0ccd036198b`, MIT. On WASI, `ls -l` builds its type and permission string from libc `st_mode`, and `ls -F` and colors mark FIFOs, sockets, executables and sticky or other-writable directories from it; `src/wasi_mode.rs` is the original stat helper. See [Upstream uutils ls](#upstream-uutils-ls). |
| `packages/coreutils/clear/{compat/termios.h,patches/clear-wasi.patch,LICENSE.ncurses}`                                                                   | Adaptation            | ncurses 6.6 (`20251230`, `X11-distribute-modifications-variant`), archive SHA-256 `355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11`. Compiles unmodified `libtinfo` and `progs/tty_settings.c` with a WASI non-tty `<termios.h>` shim, adds the `xterm-ghostty` alias in `misc/terminfo.src`, flushes stdout in `progs/clear.c` before evaluating `clear_cmd` return status, and links Waffle's shared `waffle-command-cwd.o` startup object. See [Upstream ncurses clear](#upstream-ncurses-clear).                                                                                   |
| `packages/jq/scripts/`                                                                                                                                   | Original adapter      | Upstream jqlang/jq 1.8.2 (`34f7186b86743a083a589741b6cea95293524108`) with bundled Oniguruma 6.9.10; zero upstream C patches. Links Waffle's shared `waffle-command-cwd.o` startup, deterministic `src/config_opts.inc`, bounded 512 depth macros, `-D_WASI_EMULATED_SIGNAL`, packaging, notices, native jq oracle, upstream `--run-tests` and runtime tests. See [jq WASI packaging](#jq-wasi-packaging).                                                                                                                                                                        |
| `tools/program-build-tools.ts`                                                                                                                           | Original adapter      | WASI build/verifier helper extracted from bash-web `9ef027d7` scripts `wasi-build.ts` and `verify-wasi-guests.ts`. Waffle adds verified optimization and bounded final-program name stripping with original optimizer/derivation adapters; no external Wasm parser is copied.                                                                                                                                                                                                                                                                                                     |
| `packages/awk/patches/wasi-unsupported-ops.patch`, `packages/awk/scripts/`                                                                               | Adaptation            | The One True Awk 20260426 at `5739fd79bcfc75ba7526773d0cf634521f8aca3c`. Preserves the evaluator and real `setjmp` exit behavior. Links Waffle's shared `waffle-command-cwd.o` startup object; the WASI-only patch omits unsupported signal and close-on-exec setup and rejects unavailable `system()` and command pipes with no per-program `PWD` hook. See [Optional One True Awk](#optional-one-true-awk).                                                                                                                                                                     |
| `packages/grep/patches/freebsd-grep-wasi.patch`, `packages/grep/scripts/`                                                                                | Adaptation            | FreeBSD `usr.bin/grep` (`2.6.0-FreeBSD`, `releng/14.2`, BSD-2-Clause) at `16a79708d089423ec0c3d32f25e7ca97ae58e97b`. Keeps upstream matching, traversal, and CLI; links Waffle's shared `waffle-command-cwd.o` startup object (with per-program `runtime_proc.cwd` and `chdir()` startup removed) and adapts stdio-only reads, `C` locale selection when `LC_ALL`/`LC_CTYPE`/`LANG` are all absent or empty, NUL-segmented musl `regex(3)` `REG_STARTEND` emulation, `EISDIR`, GNU-compatible `-r`/`-R`/`-H`/`-L`, and broken-pipe `141` exit. See [FreeBSD grep](#freebsd-grep). |
| `packages/tar/patches/wasi.patch`, `packages/tar/scripts/`                                                                                               | Adaptation            | `libarchive` 3.8.11 (`bsdtar`) and `zlib` 1.4; CMake/Ninja WASI build on Waffle's shared patched `wasi-libc` with shared `waffle-command-cwd.o` startup (no per-program `cwd`) and the shared libc's file modes, owners and umask, `openat`-based directory fd duplication, deferred mode error checks, and explicit rejections of unsupported ownership, ACL/xattr/fflags/chroot metadata, special nodes, and external filters. See [Optional upstream tar package](#optional-upstream-tar-package).                                                                             |
| `packages/program-support/src/{executor,io,runtime}.rs`, `src/runtime/wasi.rs`                                                                           | Adaptation            | Neutral guest support from bash-web `shell/engine/src/{executor,io,runtime}.rs` and `runtime/wasi.rs` at `ed31b2bf47fe92afa4c9568868f206f35b9add27`. Public lifetime and cancellation hooks, filesystem adapter with a shared `MemoryFs` component walk for lookups and insertions, shared stat and permission flags, guarded logical descriptor lookup and retained endpoint reopen, wire decoders, and original Waffle timers and read-readiness observations. See [Guest program support](#guest-program-support).                                                             |
| `packages/program-support/src/path.rs`                                                                                                                   | Adaptation            | bash-web `shell/engine/src/state.rs` at `e75725598dc33b83a4e3aa4279fafb07b47462cd`, MIT. Join cwd while preserving original operands for guarded lookup. See [Cooperative pathname handling](#cooperative-pathname-handling).                                                                                                                                                                                                                                                                                                                                                     |
| `packages/waffle-relay/server/vendor/web-transport-proto/`                                                                                               | Adaptation            | moq-dev/web-transport revision `8c43c0165d9a0af53f1e5cb3d82320dc32f5ef16`, `rs/web-transport-proto` (crates.io `web-transport-proto` 0.7.0, MIT). Local change: `ConnectRequest` carries the raw `:path` (kept by the decoder, sent by the encoder when set). See [WebTransport CONNECT path](#webtransport-connect-path).                                                                                                                                                                                                                                                        |
| `packages/waffle-relay/server/src/head.rs`                                                                                                               | Adaptation            | The head terminator scan `ends` ports `is_complete_fast` from hyperium/hyper `src/proto/h1/role.rs` at revision `55247767429fb29753f724b467869aa6203db532` (crates.io `hyper` 1.13.0, MIT), so the relay's head reader parses when Hyper would. The reader and replay are original. See [Relay request head reader](#relay-request-head-reader).                                                                                                                                                                                                                                  |
| `packages/waffle-relay/server/src/webtransport/`, `server/src/stream.rs`                                                                                 | Original adapter      | The native relay's WebTransport carrier and shared stream core, written against the public APIs of `web-transport-quinn` 0.14.0 and quinn 0.11. No upstream implementation is copied. See [WebTransport CONNECT path](#webtransport-connect-path).                                                                                                                                                                                                                                                                                                                                |
| `browser/gpu/upstream/{webgpu.yml,webgpu.h,LICENSE}`                                                                                                     | Unchanged copy        | webgpu-native/webgpu-headers `webgpu.yml`, `webgpu.h` and root `LICENSE` at `a1dc77409bb2b8bd80540cbf4b8db219e123e909`, BSD-3-Clause. Exact hashes are checked by the generator.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `browser/gpu/generated/tables.ts`, `tests/fixtures/gpu/waffle_gpu_stream.h`                                                                              | Mechanical derivation | Selected C signatures, descriptor order and numeric enums from the same pinned YAML. Original Waffle opcodes, wire alignment, named lowering metadata and C writer helpers are added explicitly.                                                                                                                                                                                                                                                                                                                                                                                  |
| `browser/gpu/stream.json`, `tooling/gpu-stream*.ts`, `tests/gpu-stream.test.ts`, `tests/fixtures/gpu/{expected,enums,scene-expected}.json`               | Original adapter      | Explicit triangle, scene, compute, bundle, query and copy/draw-state selection, C-to-browser policy, schema tooling and independent expected bytes. No browser implementation or WebGPU IDL enum list copied.                                                                                                                                                                                                                                                                                                                                                                     |
| `browser/gpu/{codec,lowering,replay}.ts`, `tests/gpu-scene-*`, `tests/fixtures/gpu/scene-*.ts`                                                           | Original adapter      | Creation, byte-span uploads, resource unions, explicit layouts, indexed bindings, copy/draw-state and depth/stencil controls against the pinned C schema and browser API. No upstream replay implementation copied.                                                                                                                                                                                                                                                                                                                                                               |
| `browser/gpu/{buffers,payload,metadata}.ts`, `browser/display/{open.ts,generated/graphics-layout.ts}`, `tests/gpu-async-*`                               | Original adapter      | Native mapping epochs, fixed payload ownership, checked C output projection, direct UTF-8 encoding and async controls. No upstream runtime implementation was copied. Geometry constants are generated from original Waffle selection metadata.                                                                                                                                                                                                                                                                                                                                   |
| `browser/display/{service-readers,service-protocol,launch-retention}.ts`, `browser/gpu/{access,command-reader}.ts`                                       | Original adapter      | Exact-service counted admission, queued grant retirement and original-ticket control charge retention. Original Waffle lifecycle code; no upstream implementation copied.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `browser/gpu/method-coverage.json`                                                                                                                       | Mechanical derivation | Individual object method and global function names from the pinned webgpu-headers YAML above, BSD-3-Clause. Coverage categories, pending slices, reasons and selected-call metadata are original Waffle policy; no method implementations copied.                                                                                                                                                                                                                                                                                                                                 |
| `tests/page-runner/framework-dom-page.ts`                                                                                                                | Adapted control       | Synthetic viewport CSS/event fixture based on the exact `@vitest/browser` 5.0.2 distribution. It preserves iframe-only completion matching to expose the concurrency limit and uses the synchronous snapshot reporting contract, not an installed framework replacement. See [Framework operation controls](#framework-operation-controls).                                                                                                                                                                                                                                       |
| `testing/page-runner/framework-trace-page.ts`                                                                                                            | Original adapter      | Captured native Vitest cleanup-channel observation and finite evidence ownership. No upstream message handler, cleanup implementation, or RPC expression copied. See [Framework tester trace observer](#framework-tester-trace-observer).                                                                                                                                                                                                                                                                                                                                         |
| `tools/ci-release-download.ts`, `tools/ci-bootstrap-tools.ts`, CI download actions                                                                       | Adapted code          | bun-wasm at `1bf9291451587b9b36786513dba817e855d470cb` and `b753bcd1fa4aff3089c304286c248a3da8a6e1e6`. Node-compatible API downloads and tool bootstrap, adapted to Waffle paths, inventory-based saves and Cargo input keys. See [CI release downloads](#ci-release-downloads).                                                                                                                                                                                                                                                                                                             |
| `tools/ci-release-cache.ts`, Wasmtime action, CI coverage tests                                                                                          | Original adapter      | Waffle-owned complete-asset inventory, pinned Wasmtime setup, and CI download guards. No external implementation copied. See [CI release downloads](#ci-release-downloads).                                                                                                                                                                                                                                                                                                                                                                                                       |
| `.internal/wit-surface/microsoft-browser-init.patch`                                                                                                     | Adaptation            | Microsoft vscode-wasm `wasm-component-model/src/browser/ril.ts` at `7585d3902cad4948f2f8852006d3714b2a9afb1f`, MIT. Defer the connection imports until their factories are called so the browser entry can initialize. See [WIT surface experiment](#wit-surface-experiment).                                                                                                                                                                                                                                                                                                     |
| `browser/net/lookup/name-lookup.ts`, `browser/net/lookup/address-order.ts`, `browser/net/lookup/inet-text.ts`, `browser/net/lookup/dns-send.ts`, `parsedAnswers` in `browser/net/dns-message.ts` | Adaptation | Ports of musl 1.2.6 `src/network/lookup_name.c` (`__lookup_name`, `name_from_hosts`, `name_from_dns`, `dns_parse_callback` and the destination sort), `res_msend.c` (the retry loop of `__res_msend_rc`), `lookup_ipliteral.c`, `dns_parse.c`, `inet_aton.c`, `inet_pton.c` and `inet_ntop.c`, as vendored by wasi-libc at `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (MIT) with the `waffle-computer/wasi-libc` `waffle-v0.4.5` change to `lookup_ipliteral.c`, rewritten in TypeScript over the kernel forwarder. See [Runtime name lookup](#runtime-name-lookup). |

## Rust Unix standard library

The SDK applies `tools/rust-sdk/std.patch` to [Rust 574ff7d98, library](https://github.com/rust-lang/rust/tree/574ff7d98bd6d037e5236a8453029173b32631fd/library), the rust-src component for nightly-2026-09-15. The changes in `std/src/os` and `std/src/sys` select Unix file descriptors, raw paths, metadata, clocks, entropy and the private Wasm synchronization primitives. Waffle uses the existing NuttX metadata accessors because both C layouts store timestamps in nested timespecs. Startup fills vacant standard descriptors through libc even when the child has no filesystem preopen. Process creation uses the libc spawn path and rejects requests that require a fork fallback. In `library/std/src/sys/process/unix/unix.rs`, a command with an explicit environment passes its captured PATH to `__waffle_spawnp_with_path`. An absent PATH selects the libc default. An empty value searches the child working directory. The parent environment stays unchanged.

For shared memory, `library/std/src/sys/thread_local/mod.rs` selects Rust's Unix pthread key and destructor guard. The generic Wasm guard skips destructors when a pthread returns. Both C and Rust threads now run Rust TLS cleanup on normal exit. In `library/std/src/sys/thread/unix.rs`, Waffle uses a 1 MiB default stack and reports one available CPU until libc can report the process allowance. Programs can still request parallel work.

The changes in `unwind` and `backtrace` select Wasm panic handling without native stack unwinding. `library.patch` pins the SDK libc in the private library workspace manifest and lock. The application workspace keeps its own dependency resolution.

## Rust libc bindings

The SDK starts from [rust-lang/libc 0.2.189](https://github.com/rust-lang/libc/tree/ef0906e20828777175f65caa7e681a0ce33c559a), supplied by the same rust-src component. `tools/rust-sdk/libc.patch` factors common declarations from `src/wasi/mod.rs` and `src/wasi/p2.rs` into `src/new/common`. Waffle-specific declarations in `src/new/waffle` follow the installed C headers, including the signal handler constants, open flags, variadic calls and opaque spawn storage. The C implementation still owns all host calls.

The SDK's `src/new/waffle/terminal.rs` exposes the terminal API from [Waffle libc 0.4.17](https://github.com/waffle-computer/wasi-libc/tree/5dfbf82247a5ab6d2428806e1390fb716061601a/libc-top-half/musl). Its types and constants follow `include/termios.h` and `arch/generic/bits/termios.h`. The terminal name, foreground process group and pseudoterminal calls follow `include/unistd.h` and `include/pty.h`. The ABI probe checks both installed profiles and sends a carriage return through a pseudoterminal in raw mode.

Both Rust sources use the MIT or Apache-2.0 license. The target generator, staging code, ABI comparisons and test commands are original. The Unix command uses the published same-file and walkdir crates unchanged.

## FreeBSD grep

`packages/grep` builds upstream FreeBSD `usr.bin/grep` (`2.6.0-FreeBSD`, BSD-2-Clause) from [`freebsd/freebsd-src`](https://github.com/freebsd/freebsd-src/tree/16a79708d089423ec0c3d32f25e7ca97ae58e97b/usr.bin/grep) (`releng/14.2`, revision `16a79708d089423ec0c3d32f25e7ca97ae58e97b`, files `grep.h`, `grep.c`, `file.c`, `queue.c`, `util.c`) compiled to `wasm32-wasip1` against Waffle's patched `wasi-libc` sysroot and linked with Waffle's shared `waffle-command-cwd.o` startup object so libc initializes cwd from `runtime_proc.cwd` before constructors and `main`. Exact per-file SHA-256 digests and the BSD-2-Clause notice are pinned in `packages/grep/sources.lock.json` and `packages/grep/licenses/LICENSE.freebsd-grep`.

Local changes live exclusively in `packages/grep/patches/freebsd-grep-wasi.patch` (SHA-256 pinned in `packages/grep/build-recipe.json`), with no per-program `runtime_proc.cwd`, `PWD`, or `chdir()` startup code:

- Removes unused `<bzlib.h>`, `<zlib.h>`, `<sys/cdefs.h>`, and `<sys/queue.h>` includes and guards FreeBSD-only `mmap` behind `#ifdef __FreeBSD__` so WASI uses stdio `read(2)` buffering.
- Calls `setlocale(LC_ALL, "C")` on WASI when `LC_ALL`, `LC_CTYPE`, and `LANG` are all absent or empty (calling `setlocale(LC_ALL, "")` otherwise), leaving the environment unchanged.
- Provides portable `getprogname()` and WASI `err`/`errx`/`warn`/`warnx` implementations (declared by `wasi-libc` `<err.h>` without `libc.a` definitions).
- Emulates `REG_STARTEND` via NUL-segmented calls to musl `regex(3)` and uses NUL-safe, locale-aware UTF-8 multibyte `towupper()` case folding in `litexec` for literal patterns (including pure-literal BRE/ERE and non-empty literal ERE alternations, keeping alternations with empty branches on the regex path; matching GNU `grep` and `fastGrep` under `C` and `C.UTF-8`); under `-a`, matches wholly before or wholly after embedded NUL bytes succeed, while a single regex match spanning across an embedded NUL byte does not match under musl `regex(3)`.
- Matches `--include`/`--exclude` globs against file basenames for recursively discovered files while preserving full-path matching for explicit operands (matching GNU `grep` and `fastGrep`), short-circuits `-q` across operands/recursive `grep_tree` traversal and `-L` on the first match per file, propagates mid-stream `grep_fgetln()` read failures separately from EOF with status `2`, reports `EISDIR` (`Is a directory`, status `2`) for directory operands when directory action is `read`, distinguishes `-r` (`FTS_PHYSICAL | FTS_COMFOLLOW`, matching GNU `grep -r` and `fastGrep`) from `-R` (`FTS_LOGICAL`), clears `-h` when `-H` follows, suppresses `-c` counts when `-l`/`-L` is active, aligns `-L` exit status with GNU `grep` (`0` if any input line matched, `1` otherwise), exits `141` silently on stdout `EPIPE`, and reports non-`EPIPE` stdout flush failures with status `2`.

Original adapters: `packages/grep/scripts/{build-grep,notices,test-build-route}.ts`, `packages/grep/src/{index,plan}.ts`, `packages/grep/tests/grep-wasi.test.ts`, and Waffle's `path_open` capability intersection for non-file `/dev/fd/N` descriptor aliases in `packages/waffle/core/fd-reopen.ts` and `packages/waffle/core/wasi.ts`.

## WIT surface experiment

The experiment applies a small patch to Microsoft's browser runtime abstraction in scratch.
The stock module loads the connection implementation before installing its runtime abstraction.
The patch moves two imports into the connection factories so initialization can finish. The
experiment calls the generator and its synchronous import adapter. The connection factories stay
unused. The Waffle adapter and the WIT interface are original. The generator output retains its
Microsoft header in scratch, and the upstream source tree carries the MIT notice.
[Pinned source and notice](https://github.com/microsoft/vscode-wasm/tree/7585d3902cad4948f2f8852006d3714b2a9afb1f/wasm-component-model)

## GNU diffutils

`packages/diffutils` builds `diff` and `cmp` from the GNU diffutils 3.12 release archive (`diffutils-3.12.tar.xz`, SHA-256 `7c8b7f9fc8609141fdea9cece85249d308624391ff61dedaf528fcb337727dfd`). The source paths and patch are recorded in `packages/diffutils/sources.lock.json` and `packages/diffutils/patches/gnu-wasi.patch`. The patch disables unsupported process, signal, timezone, and locale recovery APIs for WASI and disables locale-specific directory collation (`locale_specific_sorting = false`); it does not replace the comparison algorithms. `configure` disables NLS, `packages/diffutils/scripts/build-diffutils.ts` links Waffle's shared `waffle-command-cwd.o` startup object into both `diff` and `cmp`, and Wasm parity checks run through `tools/program-wasi-command.ts`. The build, packaging, and test adapters are original Waffle code. GNU diffutils is licensed under GPL-3.0-or-later.

## Portable TCP transport

The `network/` Rust exception starts from Waffle base `d9973ca6b892ecf4b8a210be5328eb2645207d0d`. Bind candidates, `socket2` dual-stack configuration, byte queues and high-water policy are adapted from bun-wasm PR116's `crates/bunwasm-host/src/net/tcp.rs` and `net/mod.rs` at `4a734933901f5ff4c403925d1589afc2a4ce2e71`. The same file at `e46abe68d70ae82f550b7c111e486f0fafbd5323` is byte-identical to that source. Graceful retirement adapts its `Conn::close`, `is_flushing`, `read_loop` and `write_loop` contracts: preserve admitted output, send FIN, discard unread input and expose writer completion. The consumer still chooses linger and exit deadlines. Native accept, reader and writer threads, mutexes, notification objects and wakeup connections are not copied. Single-threaded WASM state advances through immediate nonblocking host calls and host readiness notifications.

`network/src/native.rs` is Waffle's reference OS adapter, compiled only natively. Its interruptible wait-many and socket-pair control wake are original Waffle glue. Outgoing and accepted TCP_NODELAY retains the source's `run_open` default. Unix SO_REUSEADDR restores the native listener-reuse behavior of the source's standard-library listener. The compiled-WASM EOF test adapts the source's stronger pending-accept close assertion; it does not accept reset as success. Seccomp controls run only in disposable test children. Waffle's original module ABI uses typed binary addresses and transport error kinds. Bun retains JSON/error wording, handles, Node/Bun APIs, engine registration and policy. The virtual Rust namespace adapts Waffle's previous `browser/net/namespace.ts` behavior without granting OS sockets to browsers.

## Process admission ownership

`proc/worker-broker.ts`, `proc/filesystem-codec.ts` and `browser/process-broker.ts`
are original Waffle adapters, based on Waffle revision
`15ba700268b6199e22ef61aa0d9464798c0d9562`. This change separates queued ownership
from supervisor records, gives rejection cleanup a codec-independent discard
capability, and retains external rejection fences through quiescence and disposal.
Acquired consumers bind to the directory, slot and monotonic PID at registration or
supervisor admission. Controllers registered before publication bind through this
broker's adopted root directory before rejection cleanup. Transports retained only
for failed cleanup never establish acquisition authority. Already admitted lifetimes
come from the supervisor admission hook. Payload and acquired-controller
filesystem fences both precede confirmation. Sender-validation failure starts cleanup
for the incoming transfer before propagating the error.
A cleanup-only filesystem codec can release shared reservation tokens without a
process identity; importing still requires an identity. No upstream implementation
was copied or adapted, and no filesystem storage implementation changed.

## Original inode permission adapter

The inode permission implementation in `vfs/permissions.ts` and the WASI adapter are original Waffle code. No upstream implementation was copied.

## Patched wasi-libc preopen scan

`waffle-computer/wasi-libc` (`waffle` branch, `preopen-scan`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts wasi-libc `libc-bottom-half/sources/preopens.c` at revision `2e6fb9d8ee0c`, the source revision recorded by wasi-sdk 34. The adapted branch handles an open non-preopen descriptor in the fd-3 scan: `fd_fdstat_get` success continues to the next descriptor, `BADF` ends discovery at the first empty slot, and every other error follows the existing error path. `scripts/build-wasi-libc.sh` installs the pinned prebuilt `wasm32-wasip1` sysroot built from that fork with wasi-sdk 34. Consumers must use the resulting sysroot and pin the matching Waffle commit; Waffle does not provide a compatibility path for an unpatched libc scan.

## Extraction provenance

The repository was extracted with its rewritten commit history, including predecessor paths for the WASI shim, filesystem scaffold and memory views.

## Typed process startup failures

The original adapters in `proc/{types,outcome,wait-status,supervisor,abi,worker-client,worker-broker}.ts`
and `browser/{process-broker,worker}.ts` port the generic part of
[bun-wasm pull request 65](https://github.com/waffle-computer/bun-wasm/pull/65) at
`bed7084763154adc8bd33ee6d06eb48873eab559`, to the extracted runtime. Waffle retains
its diagnostic hooks, quiescence fences and lazy adapters. The port adds a typed
startup outcome and shell-facing wait translation without copying Bun or Node code.

## Waffle landing page

| Source                                                                                                                                                        | Class            | Revision and local change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `site/src/components/Home.astro`, `site/src/layouts/Page.astro`, `site/src/pages/{index,404}.astro`, `site/src/styles/main.css`, `site/src/scripts/home/*.ts` | Original adapter | The landing page at `/` and the 404 page, 2026-11-16. Original work for this site: the owner-approved static mock of the process-table design, built in Astro with its inline script split into typed modules for the isometric drawing (`iso.ts`, `board.ts`), the hero session (`session.ts`), the detail loops (`details.ts`) and the parts-list highlight (`parts.ts`). Local changes from the mock: honest copy for a scripted session, the code sample read from `docs/getting-started.md` and highlighted at build time, real links, self-hosted fonts, loops that wait on a gate closed while their section is off screen or the tab is hidden, and a reduced-motion frame that keeps eight terminal rows. No upstream code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `site/scripts/*.ts`, optional bundle-analysis hook in `site/astro.config.ts`                                                                                  | Original adapter | The landing smoke check and bundle inspection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `site/src/assets/*.woff2`                                                                                                                                     | Adaptation       | `martian-mono.woff2` is Google Fonts' Martian Mono v6 latin file, subset to Basic Latin, Latin-1 and common punctuation, then instanced with fontTools 4.68.0 at `wdth` 100 with `wght` 400 to 700 (15,312 bytes). `bricolage-grotesque-text.woff2` (33,524 bytes) and `bricolage-grotesque-display.woff2` (66,052 bytes) come from `ofl/bricolagegrotesque/BricolageGrotesque[opsz,wdth,wght].ttf`, version 1.001, in google/fonts at commit `6ce172f74aa355ea43eb964fa4a91570a4d3064d` (SHA-256 `413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682`). fontTools 4.68.0 `varLib.instancer` limits the text face to `wght` 400:650, `wdth` 100, `opsz` 14 and the display face to `wght` 680:750, `wdth` 90:92, `opsz` 24:96; `pyftsubset` then keeps the same Unicode ranges as `martian-mono.woff2` plus the `tnum` and `pnum` features. Both faces share one family name and split by weight, so body text (up to 650) and headings (from 680) each load only the axes they use. `fredoka-wordmark.woff2` (3,724 bytes, inlined into the page) is Google Fonts' Fredoka v17 latin file, version 2.001 (SHA-256 `ee61b48acab42fcfee4e1c398b03bbae7e09d1be8471779c440a97dc85118c16`), subset with `pyftsubset` to a to z for the wordmark; it keeps the font's kerning. The page at `/` loads 118,612 font bytes in all. The SIL Open Font License allows modified versions, and none of the three families declares a Reserved Font Name. Notices are in `site/public/assets/FONTS-LICENSE.txt`. |
| `site/public/favicon.svg`                                                                                                                                     | Original adapter | A waffle icon drawn for the site in the landing palette.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

The site has no bitmap images or video: the page at `/` draws inline SVG with CSS. Links point to Waffle's GitHub repository and documentation, the Bash Web repository and the `https://bun.sprockt.dev/` Bun sandbox. The program packages listed on the page link to their directories under `packages/`.

## Loopback namespace

`browser/net/{namespace,runtime,host,helper,protocol,ring}.ts` are original Waffle adapters.
The namespace shares localhost listeners across worker rings on the existing
helper thread. New synchronous control replies and read-credit notifications
reuse the existing request transport and ring. Socket ownership follows helper
lifetimes, with no global registry, Bun ABI code or copied upstream implementation.
See [network.md](network.md) for the consumer launcher contract and browser tests.

## Runtime name lookup

`browser/net/lookup/name-lookup.ts` gives `RuntimeNetwork.lookup` and `NetHost.lookupStart` the result a
guest's `getaddrinfo` gets: the same addresses, scope IDs, order and error for the same name,
flags, egress record and `/etc/hosts` bytes. It ports musl 1.2.6 as the pinned wasi-libc builds it
(upstream `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, fork tag `waffle-v0.4.17`):

- `src/network/lookup_name.c`: the backend order (literal, `/etc/hosts`, DNS); `name_from_hosts`
  with its `fgets` into a 512-byte line, the `#` cut, the `strstr` match that needs whitespace on
  both sides of the name (lines 64-69) and the 48-address cap; `name_from_dns` with A asked before
  AAAA, its RCODE checks, the replies read last first and `dns_parse_callback`'s cap and length
  checks; `AI_V4MAPPED`/`AI_ALL`; and the destination sort (`defpolicy`, `scopeof`, `prefixmatch`,
  the `DAS_*` key). `browser/net/lookup/address-order.ts` holds the sort.
- `src/network/lookup_ipliteral.c` with the fork's change: a scope must be decimal digits up to
  `UINT_MAX`, since WASI has no interface names.
- `src/network/res_msend.c`, lines 179-271: `browser/net/lookup/dns-send.ts` sends the queries and retries
  them as `__res_msend_rc` does with the synthetic `options timeout:5 attempts:2`. Every query
  goes out at the start and again after `retry_interval` (2.5 s) while it has no accepted reply. A
  `SERVFAIL` reply is sent again at once while the round's `servfail_retry` budget (twice the
  number of queries, reset each round) lasts, and is dropped after that. A reply with any RCODE
  but NOERROR or NXDOMAIN is dropped. The deadline is `t0 + timeout` from the start, by the
  monotonic clock, and is checked before every send and on every reply, so a page that resumes
  after a stall sends no overdue retry and takes no late reply; a query still without a reply then
  is `EAI_AGAIN`.
- `src/network/dns_parse.c`: `parsedAnswers` in `browser/net/dns-message.ts`, including its name
  skip and its use of TYPE's low byte.
- `src/network/inet_aton.c`, `inet_pton.c` and `inet_ntop.c`: `browser/net/lookup/inet-text.ts`, with
  `strtoul` saturating at wasm32's `ULONG_MAX`.

No source is copied. Local changes and reasons:

- DNS goes through the kernel forwarder's in-process `query`, not a UDP socket. The forwarder hands
  the caller the whole answer, as a guest's TCP retry gets it, so `__res_msend_rc`'s TCP path has
  no counterpart, and the port parses the first 4800 bytes as musl does.
- The returned promise belongs to one settle gate (`browser/net/lookup/lookup-gate.ts`): aborting the
  caller's signal, or the start of runtime disposal, rejects it at once with the abort reason or
  the disposal error and cancels the hosts read, retry timers and exchanges underneath, whose later
  results are ignored. A guest has no counterpart.
- The sort asks the kernel's datagram routing (`newSocketSource` in `browser/net/datagram.ts`) what
  a new UDP socket's `connect` and `getsockname` would give, instead of opening one.
- `/etc/resolv.conf` is not read: the synthetic file names only the forwarder and sets no `search`
  or `ndots`. A physical `/etc/resolv.conf` changes what guests do but not runtime lookups.
- A physical `/etc/hosts` over 1 MiB fails the lookup with `EAI_SYSTEM`; musl scans any size.

## Program dependency license texts

`tools/licenses/fluent-langneg-0.13.1-MIT.txt` is the unchanged `LICENSE-MIT` from
projectfluent/fluent-langneg-rs at `7fdc590466ea63ca2367ac10fb1b881fe561f1a8`.
`tools/licenses/intl_pluralrules-7.0.2-MIT.txt` is the unchanged
`intl_pluralrules/LICENSE-MIT` from zbraniecki/pluralrules at
`d0715d5b7cca72e228d6e6c4de154bd30dfdd06a`. The crates declare a choice of MIT
or Apache-2.0, but their published archives omit those files. Their `.cargo_vcs_info.json`
records identify these commits. The notice generator verifies those recorded revisions
and the copied text hashes before including the MIT texts. No dependency code is changed.

The checksum utilities add three more MIT-only crates whose archives omit license text.
`tools/licenses/nugine-simd-d74c030d-MIT.txt` is the unchanged root `LICENSE` from Nugine/simd at
`d74c030d9dc4f3cae02146d1f497ff62726ef09a`, recorded by both base64-simd 0.8.0 and vsimd 0.8.0.
`tools/licenses/blake2b_simd-1.0.5-MIT.txt` is the unchanged root `LICENSE` from
oconnor663/blake2_simd at `47714dc3c424e82213d7f2eb4a833e3843017be5`.

## Xargs explicit-command adapter

`packages/findutils/vendor/uutils-xargs/src/lib.rs` adapts uutils/findutils
`src/xargs/mod.rs` at `505421d4e03586efeb7b9c55adf057599e192e0a` (MIT).
`vendor/uutils-xargs/provenance.json` records the upstream hash, current files and
reversible `wasi.patch`. The original Waffle adapter calls the singular
`waffle-process-consumer` for executable lookup, exact argv/environment/cwd,
inherited descriptors, typed child outcomes and cancellation/retirement. An owned
closed-writer pipe (`runtime_proc.pipe`) supplies child EOF for stdin-driven input;
`-a` preserves stdin. `packages/findutils/scripts/build-findutils.ts` links Waffle's
shared `waffle-command-cwd.o` startup object so libc initializes cwd from
`runtime_proc.cwd` before constructors and `main`, with the per-program
`initialize_cwd()` and `runtime_proc.cwd` import removed from `uutils-xargs/src/lib.rs`
and `src/bin/xargs.rs`. Empty byte-delimited items are retained. Default print-only
echo and rejected replacement/parallel modes remain explicit. No shell, host fallback,
copied process protocol or new runtime controller is introduced. The controlled C test
utility (`tests/fixtures/xargs-child.c`) is original test-only code linked with the
same shared startup object, never a shipped command.

## Find WASI adaptation

`packages/findutils/vendor/uutils-find` adapts uutils/findutils 0.11.0 at
`505421d4e03586efeb7b9c55adf057599e192e0a` under the MIT license, archive
SHA-256 `6b2426289c34e78256c2e3de7ac9486d08227faf11b46ea004cf3cd1ae52a545`.
`packages/findutils/provenance/find.source.json` pins the vendored files and
`packages/findutils/vendor/uutils-find/wasi.patch`, and
`packages/findutils/provenance/source.json` records the relocation from bash-web
`9ef027d7b8544be7d2d84ee59beea8adf0b33cd8`. Local edits touch `Cargo.toml`,
`src/lib.rs`, `src/find/mod.rs`, `src/find/matchers/mod.rs`,
`src/find/matchers/entry.rs`, `src/find/matchers/printf.rs`, and
`src/find/matchers/type_matcher.rs`. The vendored crate exports only `find`, has no
`[workspace]` table (upstream has none either) so it joins the root workspace as a
member, and reports invalid `-files0-from` records with a failing
status while stopping after read errors. `packages/findutils/scripts/build-findutils.ts`
links Waffle's shared `waffle-command-cwd.o` startup object and
`packages/findutils/src/bin/find.rs` has no per-program `PWD` `set_current_dir` hook.

In `src/find/matchers/mod.rs`, the WASI-only parser guard rejects unsupported
predicates before matching or traversal begins. Alongside `-exec`, `-execdir`,
`-ok`, and `-okdir`, it rejects `-uid`, `-gid`, `-user`, `-group`, `-nouser`,
`-nogroup`, and `-fstype` because WASI has no file ownership or mount-type
metadata. Rejecting them during parsing stops upstream's non-Unix matcher stubs
from running against absent metadata.

Preview 1 has no FIFO filetype, so Rust's `std` reports a FIFO, a socket or a
device as an unknown file type. In `src/find/matchers/entry.rs`, the WASI-aware
`FileType::of` converts `std`'s type and, when it is unknown, asks libc's `stat`
or `lstat` (through rustix) for the entry's type. All three conversions use it:
`WalkEntry::file_type`, which caches the result so an entry is stat'd once, the
`-xtype` matcher in `src/find/matchers/type_matcher.rs`, and `-printf %Y` in
`src/find/matchers/printf.rs`. rustix has no FIFO or socket `FileType` on WASI, so
the mode is classified with the `libc` crate's `S_IF*` constants, which match
wasi-libc's. `-type`, `-xtype` and `-printf %y`/`%Y` then name `p`, `s`, `c` and
`b`.

## Ripgrep WASI adaptation

`packages/ripgrep` builds BurntSushi/ripgrep at
`6892bc2b7efe5909cbbeec8f757ed2c4c76b1d30` (MIT OR Unlicense, archive SHA-256
`bc5a3bc1c3d58a192a3c4731c6f2aa159e74b007ce6200d7f6ef05d8fb4e000e`) with
`--no-default-features`. `packages/ripgrep/patches/ripgrep-wasi.patch` adapts five
upstream files. `crates/cli/Cargo.toml` enables `libc` on WASI and
`crates/cli/src/lib.rs` checks stdin with `libc::fstat`. In
`crates/core/flags/hiargs.rs`, both builds reject `--mmap`, `--pre`, `--search-zip`
and `--hostname-bin`.

The root `Cargo.toml` adds the `wasi-threads` feature because the pinned Rust compiler
reports the same target configuration for both WASI triples. The packaged command
keeps the single-thread check in `hiargs.rs`. Only the `wasm32-wasip1-threads` gate
enables the feature, leaving thread selection to ripgrep. Its parallel walker calls
two methods in `crates/ignore/src/walk.rs` that returned "unsupported platform" on WASI.
The patch builds entries from the directory entry or `fs::metadata` without a Unix inode.

The build and notice scripts and the native and WASI tests are original Waffle
adapters. Both builds use the shared `waffle-command-cwd.o` from their target's sysroot.

## External echo entry

`packages/coreutils/crates/echo` is an original MIT adapter to unchanged
uutils/coreutils `src/uu/echo` and `src/uucore` at
`07763857f6b9a547742a994b58aef0ccd036198b`. The source receipt and copied root
license are in the coreutils family. An echo-only linker observer records actual
nonempty EBADF writes while preserving syscall results; the existing uucore
post-hook reports the failure that Rust stdout suppresses. It does not parse
arguments or duplicate echo output logic. Native closed-stdout suppression remains
a separately recorded limitation. The runtime, shared process consumer and older
coreutils implementations are unchanged.

## Memory group sources

The memory group owner, member imports and broker integration are original Waffle code. The cumulative member-page policy, fresh-growth clearing rules and member-incarnation-or-group pin ownership in `group/state.ts` are also original adapters, with no upstream implementation copied. `shm_route_group` converts ownership so shared regions can survive their creator's physical stop, using the existing owner request path and quota. The Chromium fixture image is adapted from the Engines track's unpublished 2026-10-29 shared-memory prototype `member.c`, which proved that one PIE image instantiates into one shared `WebAssembly.Memory` at several bases. The adaptation replaces `memory.grow` with `runtime_shm.group_grow`, adds `runtime_shm` region and futex calls, and runs a command loop that the test page drives through the member's own statics. Its group-pin import and command are original Waffle test additions for compiled-import and creator-stop coverage.

## English program catalog build scripts

`tools/program-locales/patch.ts` adapts uutils/coreutils `src/uucore/build.rs`
under the MIT license. The two original file hashes and upstream revisions are
recorded in `tools/program-locales/sources.json`. The generated patched source
retains the original copyright header and, for revision
`07763857f6b9a547742a994b58aef0ccd036198b`, its target configuration aliases.
Waffle replaces the upstream directory scan with its original single-program
English catalog generator. The build wrapper never edits the dependency caches.
Original dependency identities and license notices remain unchanged.

The wrapper, input selection, generation, locking, and proof collection are original
Waffle adapters. They record source and generated hashes separately from final guest
hashes. The shipped command code and uucore language fallback are not patched.
See [English program catalogs](program-locales.md) for coverage and build identities.

## Program artifact finalization

`tools/program-build-tools.ts` originated in bash-web `9ef027d7`, from
`scripts/wasi-build.ts` and `scripts/verify-wasi-guests.ts`. The supported
`@waffle-os/runtime/tooling` export packages these canonical sources with their
optimizer and derivation dependencies. Package preparation copies exact source
bytes and emits Node modules; generated copies are not edited. Packaged derivations
bind the original source hashes and Waffle build commit rather than a consumer's
Git checkout. The libc builder and scanner patch still come only from the explicit
`recipe.waffle` directory. Its original byte reader
now rejects integers outside the Wasm u32 range. Waffle's original `stripWasmNames`
removes only complete custom sections whose name is exactly `name`, retaining every
other encoded byte. The original `stageProgram`, `program-optimize.ts` and
`program-derivation.ts` adapters run pinned external Binaryen before the existing
verifier, then apply that byte transform and bind both steps to final staged bytes.
No Binaryen implementation is copied into this repository. Named compiler inputs,
locale proofs and accepted Python producer receipts remain unchanged. Optimized code
is verified while names remain available; final hashes follow stripping. Python's
separate derivation preserves its original producer identity.

## External nl entry

`packages/coreutils/src/bin/nl.rs` is an original MIT adapter to unchanged
uutils/coreutils `src/uu/nl` and `src/uucore` at
`07763857f6b9a547742a994b58aef0ccd036198b`. The pinned dependency owns numbering,
file traversal, byte input/output, help, and diagnostics. The source receipt is
`packages/coreutils/provenance/nl.source.json`; the family notices retain upstream
MIT licenses and production dependency notices.

The original `nl_bre` module normalizes numbering-style arguments with upstream's
option parser. It follows the original Waffle grep adapter's common BRE literal,
operator, and branch-anchor rules at Waffle `19b3a67`. Backreferences are explicitly
rejected, so this does not claim complete GNU BRE parity. Matching is byte-oriented.
There is no native command, Bash, or second-runtime fallback. The nl-only TypeScript
oracle runs GNU separately as a test reference and compares identical inputs.

## jq WASI packaging

`packages/jq/sources.lock.json` pins the official `jq-1.8.2.tar.gz` release archive (`34f7186b86743a083a589741b6cea95293524108`, SHA-256 `71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af`), which bundles Oniguruma 6.9.10 and decNumber. No upstream C files are patched. The original Waffle build script compiles jq for `wasm32-wasip1` against Waffle's shared patched `wasi-libc` sysroot and links `waffle-command-cwd.o` (shared K2 command-cwd startup before constructors) with `--with-oniguruma=builtin`, `--disable-docs`, `-D_WASI_EMULATED_SIGNAL`, `-lwasi-emulated-signal`, a 1 MiB C stack, a 256 MiB memory cap, deterministic sanitized `src/config_opts.inc`, and all seven `MAX_*_DEPTH` macros set to `512`. Packaging, license notice assembly, exact native `jq-1.8.2` oracle checks, upstream `--run-tests`, non-root cwd qualification through `tools/program-wasi-command.ts`, and Waffle runtime tests are original Waffle adapters. Declared WASI profile limits are recorded in `packages/jq/docs/compatibility.md`.

## Optional upstream tar package

`packages/tar/sources.lock.json` pins the `libarchive` 3.8.11 (`bsdtar`) and `zlib` 1.4 release tarballs, their SHA-256 digests, `packages/tar/patches/wasi.patch`, and the verified license closure (`BSD-2-Clause`, `BSD-3-Clause`, public domain `archive_parse_date.c`, selected `CC0-1.0` branch for `archive_blake2*`, `Zlib`, and `wasi-libc`). The WASI patch guards all changes with `#ifdef __wasi__` so the native oracle compiles from the same tree. It duplicates directory descriptors via `openat(fd, ".")`, runs deferred directory `chmod` checks via `archive_write_close`, surfaces `ENOTSUP` for unsupported SUID/SGID/file-sticky bits under `-p` and special nodes, and rejects unsupported ownership, metadata flags, and external compression filters explicitly. File modes, owners and the umask come from the [shared libc](#shared-libc-file-modes) unchanged. Guest `cwd` links Waffle's shared patched `wasi-libc` CRT (`waffle-command-cwd.o`) with no per-program `cwd` shim, verified through `tools/wasi-command-startup-inventory.ts` (`tar-libarchive-c`). See `packages/tar/docs/compatibility.md`.

## External date entry

`packages/coreutils/crates/date/src/main.rs` is an original MIT adapter to unchanged
uutils/coreutils `src/uu/date` and `src/uucore` at
`07763857f6b9a547742a994b58aef0ccd036198b`. Upstream owns date parsing,
formatting, timezone resolution, file timestamps, and wall-clock reads. Working
directory setup comes from Waffle's shared `waffle-command-cwd.o` startup object,
and the entry rejects the parsed `set` option on every target before execution.
It cannot set the native host clock during verification.
The optional date-localization feature is disabled under the family's English-only
locale policy. No date parser, timezone data, clock data, or command implementation
is copied or fabricated. The receipt is
`packages/coreutils/provenance/date.source.json`. GNU date is a hash-pinned test
oracle only, never a production fallback. A declared fixed clock belongs only to
the Node WASI comparison fixture. The actual runtime test uses the real clock and
file metadata on the caller's single runtime.

## Checksum entries

`packages/coreutils/crates/checksums` builds `b2sum`, `cksum`, `md5sum`, `sha1sum`, `sha224sum`,
`sha256sum`, `sha384sum`, `sha512sum` and `sum` from uutils/coreutils revision
`07763857f6b9a547742a994b58aef0ccd036198b`, under MIT. The checksum algorithms, streaming reader
and record parser remain upstream. `scripts/prepare-checksum-source.ts` exports that exact revision
into `packages/coreutils/.sources/checksums`, applies
`crates/checksums/patches/selected-io-and-escaped-records.patch` and seals every generated file in
a receipt. The patch makes absent standard descriptors fail only when selected, propagates
verification write errors and decodes escaped checksum records once. Working directory setup comes
from Waffle's shared `waffle-command-cwd.o` startup object (`runtime_proc.cwd`, not `PWD`), with
no local cwd adapter.

Locale selection embeds only the utility's English catalog, the common uucore catalogs and, for
every utility except legacy `sum`, `checksum_common`. It accepts the owned dependency only through
its receipt hash and keeps the generated catalog source in each proof.
`packages/coreutils/provenance/checksums.source.json` records package paths, upstream hashes, the
patch hash, license and fixture identity. GNU coreutils 9.12 is a version- and hash-checked test
oracle, never a runtime fallback.

## Optional One True Awk

`packages/awk` builds the authoritative `onetrueawk/awk` archive at `5739fd79bcfc75ba7526773d0cf634521f8aca3c` (SHA-256 `14b636bec87f5817012d883b9b318e808eee28881a7b4388f92ef6b5f940d7ef`). The package keeps its Lucent license and upstream `FIXES`. `packages/awk/scripts/build-awk.ts` links Waffle's shared `waffle-command-cwd.o` startup object from the patched `wasi-libc` sysroot so libc initializes cwd from `runtime_proc.cwd` before constructors and `main`, with no per-program `PWD` or `chdir()` hook. `packages/awk/patches/wasi-unsupported-ops.patch` omits native `SIGFPE` and close-on-exec setup and rejects unavailable `system()` and command-pipe operations; it leaves expression evaluation, parsing, field processing, and nonlocal exit unchanged. Real `setjmp` and `longjmp` use the shared sysroot's `libsetjmp.a` and standard Wasm exception handling. Package notices retain incorporated `wasi-libc` notices. Native oracle fixtures build from the same archive and patch with the WASI guards inactive, and Wasm parity checks run through `tools/program-wasi-command.ts`. Build, tests, catalog, and receipts are original Waffle adapters.

## Guest program support

`packages/program-support` owns the neutral executor, cancellation, descriptor and
filesystem code originally extracted from bash-web. The public hooks follow
`shell/engine/src/executor.rs`, `io.rs`, `runtime.rs` and `runtime/wasi.rs` at
`ed31b2bf47fe92afa4c9568868f206f35b9add27`, under the retained MIT license.

The directory page reader, Preview1 filestat decoder, runtime permission decoder,
buffered source and weak endpoint behavior are reused without shell policy.
Waffle makes the existing cancellation and event registrations public, adds a
kind-and-id readiness notification that releases its registry borrow before waking,
and exposes stack measurements only for tests or the opt-in `stack-observation`
feature. `WasiAbi::with_inherited_fds` accepts the embedding's launch metadata and
uses the existing bounded root-preopen scan. Shell process groups, access requests,
signals and prompt imports remain in bash-web.

Waffle's deadline registry, fused `Sleep`, poll-timeout conversion and
non-consuming read-readiness dispatch are original additions. They extend the
existing executor and descriptors so consumers do not copy scheduling or I/O
internals. Runtime read observation uses one existing kind-0, zero-time
subscription and never dispatches other waiters. No upstream implementation or
new host ABI is copied. The existing `proc/abi.ts` zero-time read scan reports
regular files ready without entering pending-I/O or shared-offset waits;
positive and indefinite poll waits retain their completion semantics.

In `packages/program-support/src/io.rs`, `MemoryFs` now routes `stat`, `open`,
`mkdir`, `set_executable`, `read_file`, `write_file`, and `open_dir` through one
component-by-component walk. Paths with `.`, `..`, or repeated slashes, such as
`./-input` from bash-web, could miss existing files or insert unnormalized keys.
Walking each component in order verifies every traversed directory before
applying `..`, rejects trailing slashes on non-directories, and keeps lookup
and insertion keys canonical across `MemoryFs` operations.

In `packages/program-support/src/runtime/wasi.rs`, `WasiAbi::stat` passes the same
lookup flag to `path_filestat_get` and `runtime_fs.path_permissions_get`. The adapted
bash-web code at `ed31b2bf47fe92afa4c9568868f206f35b9add27` forwarded the flag only to
`path_filestat_get`. Matching final-symlink rules prevent link permissions from
being combined with target metadata. The host flag support in
`packages/waffle/core/wasi.ts` is original Waffle code.

Cooperative opens in `packages/program-support/src/{io,runtime}.rs` and
`src/runtime/wasi.rs` route original path components through a guarded filesystem lookup.
The runtime adapters use `runtime_fs.path_open_cooperative` to confirm direct logical aliases
and `runtime_fs.fd_reopen_alias` to reopen the retained endpoint. MemoryFs records read-only
mount authority on native open descriptions. The host lookup and result leases in Waffle's
TypeScript VFS and WASI code are original adapters.

[Program-support APIs](../packages/program-support/docs/api.md) lists the public
contracts. Native public-API tests cover descriptor lifetime, allocation accounting,
cancellation, reentrant notification, stat and directory decoding. The WASI library
check compiles the import adapter without building any guest program.

## Cooperative pathname handling

`packages/program-support/src/path.rs` adapts `join_cwd` from bash-web
`shell/engine/src/state.rs` at `e75725598dc33b83a4e3aa4279fafb07b47462cd` under the retained MIT
license. Joining retains empty and absolute operands, dots, parent components, repeated slashes,
and trailing slashes for the filesystem to check.

## Upstream coreutils utilities

`packages/coreutils/crates/utilities` builds `cat`, `head`, `mkdir`, `seq`, `tail`, and `dd` from
[`uutils/coreutils`](https://github.com/uutils/coreutils/tree/07763857f6b9a547742a994b58aef0ccd036198b)
`0.13.0` at revision `07763857f6b9a547742a994b58aef0ccd036198b` under the MIT license (root
`LICENSE` SHA-256 `29953405eaa3dcc41c37d1621d55b6a47eee93e05613e439e73295029740b10c`).
`packages/coreutils/provenance/utilities.source.json` pins every upstream manifest, source file,
English locale catalog, and the patch digest. `uu_seq` and `uucore` stay unpatched.
`dd` reports progress from a worker thread, so it links the `wasm32-wasip1-threads` sysroot; the
other utilities link `wasm32-wasip1`.

`packages/coreutils/scripts/prepare-utilities-source.ts` exports that revision into
`packages/coreutils/.sources/utilities`, applies
`packages/coreutils/crates/utilities/patches/wasi-utilities.patch` (SHA-256
`1d707c1ef029f7f4bc585cd141364a77acb65bf9114bec390bf021342c60e1d5`), and seals the generated tree in
`waffle-source.json`. The patch edits six upstream files only for WASI behavior:

- `src/uu/cat/src/cat.rs`: opens non-stdin operands before stat on WASI so `/dev/null`,
  `/dev/stdin`, and `/dev/fd/N` work, rejects directories via zero-right `fd_fdstat_get`, checks
  initial stdin state on `-`, and emits operand diagnostics immediately when observed so earlier
  errors are reported before a later broken stdout pipe exits `141`.
- `src/uu/dd/src/dd.rs`: takes descriptor 1 directly for standard output on WASI, where Rust's
  standard library cannot duplicate a descriptor (`try_clone_to_owned` is unsupported on
  `wasm32`), so `dd` without `of=` writes to stdout. `dd` closes that descriptor when the copy
  ends, which changes only its own descriptor table.
- `src/uu/head/src/head.rs`: enables seekable stdin continuation on WASI through
  `ManuallyDrop<File>` on fd 0 with an initial closed-stdin check, skips seek restoration when
  `FD_SEEK` is unavailable so `FD_READ | FD_TELL` descriptors stay usable, falls back to streaming
  backward scans when metadata is unavailable, and updates `find_nth_line_from_end` and
  `head_backwards_on_seekable_file` to preserve nonzero starting offsets on seekable inputs.
- `src/uu/mkdir/src/mkdir.rs`: rejects `-m` bits outside Waffle's `01777` directory mask with
  `ENOTSUP` before mutating the filesystem, applies explicit `-m` modes on newly created leaf
  directories through `__wasilibc_find_relpath` and `runtime_fs.path_filestat_set_mode`, and
  removes the newly created leaf if setting its mode fails.
- `src/uu/tail/src/paths.rs` and `src/uu/tail/src/tail.rs`: reads initial stdin state for
  `stdin_is_bad_fd`, routes `/dev/stdin` through `tail_stdin`, limits the pre-open `metadata()`
  not-found guard to Windows so `/dev/null` and `/dev/fd/N` open cleanly, rejects opened directory
  descriptors in `open_wasi_file` via zero-right `fd_fdstat_get`, and falls back to
  `unbounded_tail` when `file.metadata()` is unavailable on stat-less readable pipes.

Original Waffle adapters in this crate and family are `crates/utilities/src/stdio.rs`,
`crates/utilities/src/bin/{cat,dd,head,mkdir,seq,tail}.rs`, `crates/utilities/build.rs`,
`crates/utilities/tests/utilities.rs`, `scripts/prepare-utilities-source.ts`,
`scripts/build-utilities.ts`, `scripts/utilities-source.test.ts`, `tests/utilities-wasi.test.ts`, and `tests/dd-wasi.test.ts`.
`stdio.rs` records initial `fd_fdstat_get(0)` and `fd_fdstat_get(1)` before file opens, exports
`waffle_fd_is_dir` via `fd_fdstat_get`, and wraps `__wasi_fd_write` so nonempty writes to an
initially closed fd 1 fail with `EBADF` without touching a reused descriptor. Broken stdout pipes
are handled by Waffle's kernel `SIGPIPE` delivery rather than a local `stdio.rs` shim. Working
directory setup comes from Waffle's shared `waffle-command-cwd.o` startup object, with no local cwd
hook. Each binary
embeds only its own English catalog and the two common `uucore` catalogs through
`tools/program-locales`.

## Upstream uutils env

`packages/coreutils/vendor/uutils-env` vendors `src/uu/env` from
[`uutils/coreutils`](https://github.com/uutils/coreutils/tree/07763857f6b9a547742a994b58aef0ccd036198b)
`0.13.0` at revision `07763857f6b9a547742a994b58aef0ccd036198b` under the MIT license (root
`LICENSE` SHA-256 `29953405eaa3dcc41c37d1621d55b6a47eee93e05613e439e73295029740b10c`).
`packages/coreutils/vendor/uutils-env/provenance.json` pins every upstream source digest
(`upstreamManifestSha256` `02d68cd6c9ea4380294e61fa7c67a5fbfb4ee45853eed63a65497db988099b46`) and
local file digest. `packages/coreutils/scripts/notices.ts` verifies the vendored file and license
digests before emitting `dist/THIRD_PARTY_NOTICES.txt`. `src/diagnostics.rs`, `src/native_int_str.rs`,
`src/split_iterator.rs`, `src/string_expander.rs`, `src/string_parser.rs`,
`src/variable_parser.rs`, and `locales/{en-US,fr-FR}.ftl` remain unmodified upstream files.

Local changes are recorded in `packages/coreutils/vendor/uutils-env/wasi.patch` (SHA-256
`52ba71b2c33aaff64c65e67f57989ef0c1af455d75b50c8a29500efe72823017`):

- `src/env.rs` (upstream SHA-256
  `fc6a2c309165889137e53342ce721aced87280b5db6c375cbb9383ae2f9a2880`): gates Unix-only and non-WASI
  execution imports and `make_error_no_such_file_or_dir` off WASI, calls
  `wasi_support::validate_options(matches)` during option parsing, enables `-a`/`--argv0` on WASI,
  and dispatches child execution to `wasi_support::run_program(&prog, &arg0, args)`. Upstream
  argument parsing, `-S` string splitting, environment mutation, printing, and `-C`/`--chdir`
  handling stay intact with no per-program `runtime_proc.cwd` bootstrap.
- `Cargo.toml` (SHA-256 `80d39c18ce42589e936b114e40422771d8acbab243503b5238e23fe27946a52f`): adds
  `waffle-process-consumer` for `target_os = "wasi"` and resolves `uucore` from the pinned
  workspace source.

Original Waffle adapters are `packages/coreutils/vendor/uutils-env/src/wasi_support.rs` (SHA-256
`e14da8d468a6fb91ebc9a96a2c17b4bf6dce5a51c4f0dc58d2af809d27cb5e23`) and
`packages/coreutils/src/bin/env.rs`. `wasi_support.rs` rejects unsupported signal options
(`--ignore-signal`, `--default-signal`, `--block-signal`, `--list-signal-handling`) with status
`125`, reads `std::env::current_dir()` (initialized from the process launch cwd by Waffle's shared
`waffle-command-cwd.o` startup object and updated by upstream `-C`/`--chdir` when passed), resolves
the target executable against `PATH`, launches the child through `waffle_process_consumer::run`
with `inherited_descriptors()`, and maps host and interrupt errors to POSIX `env` exit codes
(`125`, `126`, `127`, or `128 + signal`). `src/bin/env.rs` is a thin entry linking shared
`waffle-command-cwd.o` with no local cwd hook.

## Upstream uutils ls

`packages/coreutils/vendor/uutils-ls` vendors `src/uu/ls` from
[`uutils/coreutils`](https://github.com/uutils/coreutils/tree/07763857f6b9a547742a994b58aef0ccd036198b)
`0.13.0` at revision `07763857f6b9a547742a994b58aef0ccd036198b` under the MIT license (root
`LICENSE` SHA-256 `29953405eaa3dcc41c37d1621d55b6a47eee93e05613e439e73295029740b10c`).
`packages/coreutils/vendor/uutils-ls/provenance.json` pins every upstream source digest and local
file digest. `packages/coreutils/scripts/ls-source.test.ts` checks that the pinned upstream files
with `wasi.patch` applied are the vendored sources, and `packages/coreutils/scripts/notices.ts`
verifies the vendored digests before emitting `dist/THIRD_PARTY_NOTICES.txt`. `src/config.rs`,
`src/dired.rs`, `src/output.rs`, and `locales/{en-US,fr-FR}.ftl` remain unmodified upstream files;
upstream's `src/main.rs` and benches are not vendored, as `packages/coreutils/src/bin/ls.rs` is the
entry.

Preview 1 has no FIFO filetype and Rust's stable `std` names only files, directories and symbolic
links on WASI, so upstream's non-Unix branches print `-` and placeholder permission bits for every
entry and never classify a FIFO or socket. Local changes are recorded in
`packages/coreutils/vendor/uutils-ls/wasi.patch` (SHA-256
`480b3285e40cc9a80e7e5b43717be0b5613e3ce70886f449d1784b86eb02a5dd`):

- `src/display.rs`: on WASI, the long format takes its type and permission string from
  `wasi_mode::permissions`, and `classify_file` adds `|` to a FIFO, `=` to a socket and `*` to an
  executable regular file.
- `src/colors.rs`: on WASI, the FIFO, socket, device, setuid, setgid, executable, sticky and
  other-writable indicators come from `wasi_mode::indicator`, both for `LS_COLORS` codes and for the
  lscolors styles, so GNU's built-in colors apply without `LS_COLORS` and `ln=target` colors a link
  by its target's mode. lscolors classifies these by mode only on Unix. The `mode` bit constants
  are shared with the WASI helper.
- `src/ls.rs`: declares the WASI-only `wasi_mode` module and gives `PathData` a WASI-only cache for
  the entry's `st_mode`.
- `Cargo.toml` (SHA-256 `8562fb4be890a8dbb68bc166a5666b3e249b9d52ffed05582b914efb8e3fc4d9`): resolves workspace dependencies to
  explicit versions, `uucore` from the pinned Git source, adds `rustix` with `fs` for
  `target_os = "wasi"`, and drops upstream's SELinux and SMACK features, whose gated code stays inert.

The original Waffle helper is `packages/coreutils/vendor/uutils-ls/src/wasi_mode.rs` (SHA-256
`7acfd4bdfc5dfb66176b0d4008d32d0913e705ca068b0f1cda83683420f5fed1`). It calls libc's `stat` or `lstat` through
rustix, following a final link only when ls dereferences the entry, and classifies `st_mode` with
uucore's portable `uucore::fs::mode` constants, because rustix has no FIFO or socket `FileType` on
WASI. The long format formats the mode with upstream `uucore::fs::display_permissions_unix`, and
falls back to upstream `display_permissions` when the entry cannot be stat'd. Each entry is stat'd
at most once, and only when the long format, `-F` or a color needs its mode.

## Pipe slot lifetimes

`proc/pipes.ts` extends Waffle's original ring implementation at
`1722b65e81b1b37d3931d9fc1e078ee33d8b4b8d`. Header offset 36 holds a finite incarnation
and a synchronous mutation count. The counter prevents delayed payload, close, revoke and
relay operations from changing a replacement slot. Writer reuse continues cursors and old
committed records; reader reuse waits for full relay recovery. A terminated section owner
quarantines its slot. The registry retains append-only cells and its unchanged default cap.
The earlier wrap/copy scheme originated in Waffle's `browser/worker.ts` SharedPipe, not an
external source. These lifetime rules and host allocation hook are original adapters, with
no upstream code copied or adapted. Paged ring storage, with a per-pipe page pool and
writer-reserved pages, is an original design modeled on the Linux `pipe_buffer` page ring
(`fs/pipe.c`); no Linux code was copied or adapted.

## Preview 1 launch socket adapter

`browser/preview1-network.ts`, `browser/preview1-network-types.ts` and
`browser/preview1-socket.ts` are original Waffle adapters based on the injected connector at
`ad4afb4eb2a374a841dbfbcf7136e4c8399e63e6`. They retain the helper on the responsive owner,
carry a ring and MessagePort to the worker, and wrap each NetHost connection in a shared
socket description. The descriptor and WASI changes add standard Preview 1 socket operations,
readiness and directional shutdown. The WAT and C fixtures are original test programs.
No Bun, Node, wasi-libc or other upstream implementation was copied or adapted for this work.
The existing wasi-libc patch remains unchanged.

## WebTransport CONNECT path

The native relay server (`packages/waffle-relay/server`) serves WebTransport with `web-transport-quinn` 0.14.0 over quinn 0.11. Before it accepts a session it must check the request's route on the bytes the client sent. The pinned `web-transport-proto` 0.7.0 decoder builds `ConnectRequest::url` with `Url::parse`, which resolves dot segments, turns backslashes into slashes and drops tabs and newlines, and its QPACK decoder is private, so the original `:path` cannot be recovered from the public API.

`server/vendor/web-transport-proto/` is crates.io `web-transport-proto` 0.7.0, published from moq-dev/web-transport revision `8c43c0165d9a0af53f1e5cb3d82320dc32f5ef16` (`rs/web-transport-proto`), with its benches, tests, changelog and README removed and the MIT license file added. The one source change is in `src/connect.rs`: `ConnectRequest` gains `raw_path: Option<String>`, set to the decoded `:path` bytes in `decode_headers` and `None` for locally built requests. The encoder sends `raw_path` verbatim when it is set, so the server's tests can send route aliases that `Url` would normalize away. Its `Debug` output is unchanged, so a query string is not logged. `server/Cargo.toml` applies it with `[patch.crates-io]`. Once an upstream release exposes the raw path, the vendored copy is deleted.

The carrier itself (`server/src/webtransport/`) and the stream core it shares with WebSocket (`server/src/stream.rs`) are original code that uses only the public APIs of `web-transport-quinn` and quinn.

## Relay request head reader

`packages/waffle-relay/server/src/head.rs` reads each request head before Hyper sees the connection, so a peer holding a partial head costs only that head's bytes. To reach the same verdict as Hyper on the same bytes, it follows Hyper 1.13.0's read order: one read per parse decision, a full parse of the first read, then a fresh parse only once newly read bytes hold a head terminator. `ends` is that terminator scan, `is_complete_fast` in `src/proto/h1/role.rs` at [hyperium/hyper revision `55247767429fb29753f724b467869aa6203db532`](https://github.com/hyperium/hyper/blob/55247767429fb29753f724b467869aa6203db532/src/proto/h1/role.rs), rewritten with `starts_with` and otherwise unchanged. Recheck it when the relay moves to a new Hyper release.

## GPU stream schema foundation

`packages/waffle/browser/gpu/upstream/webgpu.yml` is an unchanged copy of
webgpu-native/webgpu-headers `webgpu.yml` at
`a1dc77409bb2b8bd80540cbf4b8db219e123e909`, SHA-256
`9268864efc29edc2e4fa40949643d14ae5bf6664447eadfccdeaefe7e14d130b`.
The adjacent unchanged BSD-3-Clause `LICENSE` has SHA-256
`17420d366df90c474bd70ad474694956cdb7fc64be70387a49a45458c4152d22`.

The checked-in TypeScript tables and C fixture header mechanically derive selected C argument
order, struct members and numeric enums from that source. The C header describes wire bytes,
not native C struct padding, and uses Waffle-prefixed names so it can be included alongside
`webgpu/webgpu.h`. Its cursor writes explicit little-endian bytes. It is fixture support, not a
C client library.

The selection file and generator are original Waffle code. The instance root, callback-result
handles, event callback omission, surface output/status replies, queue property, WGSL chain,
automatic pipeline layout, dictionary names and supported browser enum mappings are explicit
Waffle adaptations. YAML does not supply these browser semantics. Unsupported values remain
classified and rejected by the tooling's lowering checks. No WebGPU IDL list was copied.

The independent expected-byte and enum files were written against the corrected wire contract
and the pinned upstream C declarations before any replay implementation. `check:gpu-stream`
checks both generated outputs and hashes the YAML, license, selection, generator, layout tooling
and independent fixture inputs. This foundation activates no runtime GPU capability.

The textured-scene extension derives buffer, texture, sampler, bind-group and pipeline-layout
descriptors from the same pinned `webgpu.yml`. Upload lowering replaces the C data pointer and
paired size argument with an explicit byte span. Binding-layout arms, bind-group resource unions,
whole-size and copy-stride sentinels require named policies rather than native C layout copies.
The browser member names and policies were checked against `gpuweb/gpuweb` `spec/index.bs` at
`4e829b310ba7381034b93b974eb1a6aabfb464f7`. No specification prose, IDL enum list or browser code
is copied. Independent scene byte vectors extend the generation freshness inputs. Bounded native
controls exercise the generated stream against Chromium WebGPU; they do not substitute for the
compiled guest scene or complete G1.

The compute extension derives synchronous pipeline creation, compute-pass descriptors and the
complete ordinary compute-pass command inventory from the same YAML pin. Its original adapters
reuse constant records, automatic layouts, timestamp sentinels and checked numeric conversion.
Immediate data replaces the C pointer and size with one byte span. Browser names, immediate
layout size and WGSL immediate-address-space controls were checked against the same pinned
`spec/index.bs` and `wgsl/index.bs`. Independent compute vectors are freshness inputs. Native
shader-written readback controls are trusted host observations, not guest G2 mapping support.

The bundle/query extension derives the complete render-bundle encoder inventory, query descriptors
and pipeline binding-layout getters from the same pinned YAML. The generator preserves the C
receiver/result order, array counts, integer alignment and immediate pointer/size pairing. Bundle
records use a typed resumable encoder cursor and bind the guest-owned finish result. Query types
and browser dictionary members use explicit mappings. These are original adapters, not copied
browser code. Independent bundle/query literals are freshness inputs. SwiftShader pixel and query
controls use trusted-host readback only and do not claim G2 mapping or compiled guest acceptance.
The existing compute-native controls are still not CI-wired.

The copy/draw-state extension derives command-encoder copies, clear, debug commands, render-pass
immediates, indirect draws, render state and explicit buffer/texture destruction from the same
pinned `webgpu.yml`. Opcodes 69–88 append to the unchanged 1–68 layouts. The C copy-buffer
layout becomes the browser's flat copy dictionary. Stride and whole-size sentinels use named
policies, and immediate data replaces only the C pointer and size pair. These mappings and tests
are original adapters. The single `depth24_plus_stencil8` format maps explicitly to
`depth24plus-stencil8` for stencil-state controls. Acquired frames expose their actual native
texture, with separate discard bookkeeping. No browser implementation, specification prose or IDL enum list is copied.
Independent copy/draw byte literals are generation freshness inputs. Native SwiftShader controls
use trusted-host readback to check row offsets, draw state and destruction validation. They do
not qualify compiled guests, guest G2 mapping, full G1, or untested hardware. These native controls
are not currently all CI-wired.

## GPU method coverage classification

`packages/waffle/browser/gpu/method-coverage.json` mechanically derives method and global function
names from `webgpu-native/webgpu-headers/webgpu.yml` at
`a1dc77409bb2b8bd80540cbf4b8db219e123e909`, under the adjacent BSD-3-Clause license.
The per-declaration classifications, reasons, pending slices and selected-call metadata are
original Waffle policy. `tooling/gpu-coverage.ts` and `tests/gpu-coverage.test.ts` are original
validation adapters. They parse the pinned YAML with Bun, reject missing or stale entries and
compare selected calls with the existing stream and generated lowering metadata. They copy no
WebGPU implementation and implement no future C client.

## GPU asynchronous output schema

The unchanged `browser/gpu/upstream/webgpu.h` is from webgpu-native/webgpu-headers
`webgpu.h` at `a1dc77409bb2b8bd80540cbf4b8db219e123e909`, under the adjacent BSD-3-Clause
license. The generator checks its hash with the YAML and license. The source-ABI control
compiles against this real header, not a reconstructed sentinel declaration.

The geometry-only `browser/display/generated/graphics-layout.ts` contains original Waffle
arena constants generated from selection metadata, not native C padding or upstream code.
It keeps display and guest startup independent of the full GPU metadata tables.

The G2 tables and generated wire header derive selected calls 107 through 120, completion
kinds 16 through 19 and output structures from the same YAML. Mutable C outputs and callback
signatures are checked before pointer removal. Both kinds of extensible output structure
encode an explicit empty chain. Payload-directory constants and source-size sentinel
normalization are original Waffle protocol rules. Independent literals cover these bytes.

## Framework operation controls

The synthetic viewport controls in `tests/page-runner/framework-dom-page.ts` adapt
`page.viewport` in `@vitest/browser` 5.0.2 `dist/context.js` and the CSS/done/fail
route in `dist/client/__vitest_browser__/orchestrator-M9828UZ-.js`. The exact npm
archive is pinned in `bun.lock` with SHA-512
`nX9xXZ/j8YfU7KTeFa+tpSP331SbI81qBQTASRlcopYeaTgBerNmJryzHXHrFOW0NYldd3Dn5gw651zGnmaQzw==`.
The upstream package uses the MIT license.

The fixture uses a synthetic iframe identifier, local HTTP provider dispatch and
renamed window-message events instead of the framework's BroadcastChannel and
RPC. It retains iframe-only completion matching, CSS resizing and done/fail
ordering. These adaptations isolate sequential sizing, same-size completion,
restoration and the concurrent-call correlation limit without importing original
tests. Its reporting calls now use snapshot factories and await real synthetic lifecycle
boundaries. This changes only the local observation adapter, not the upstream viewport
algorithm or clocks. They do not qualify the installed ordinary page method or an official
screenshot callback. Fixture callback bytes are explicitly not a DOM image.

The shared host operation boundary, callback scopes, recursive joins, local
closure fact, document invalidation and transport ownership checks are original
Waffle adapters. They copy no SDK screenshot, image conversion or filesystem
implementation. Consumer registration and mutable-context integration remain
consumer-owned work.

The reporting reservation, scalar heartbeat failure/cancellation protocol and CPU realm controls
are original Waffle adapters. They copy no Vitest hooks or RPC implementation. The CPU controls
promote the retained reporter-fault reproducer's use of actual reporter, collector and owned host
paths. The later paired consumer owns the exact installed Vitest patch and its provenance.

## GPU reader retirement

The display service fence, grant frame lease and physical read adapter are original Waffle
implementations. No upstream path or revision applies. They preserve the existing ring format
and guest ABI while closing dedicated-service access before page retirement. The ticket receipt
listener and retain-only accounting rules are also original adapters. They retain original charges
across independent shared-buffer clones and late delivery, without identifying backing by wrapper
equality or charging an open clone again.

## Framework tester trace observer

`testing/page-runner/framework-trace-page.ts` is original Waffle code against
`@vitest/browser` 5.0.2. The inspected distribution paths are `dist/client.js`,
`dist/client/__vitest_browser__/orchestrator-M9828UZ-.js`, and
`dist/client/__vitest_browser__/tester-COH68OX9.js`. The client's SHA-256 is
`e5a46a0da670e50e7cce2f3eb367c1403911a8c7459f368c058b177a37604270`.

The adapter uses the actual native channel constructed from the own-data session
identity and matches own-data `event`, `iframeId`, and `messageId` fields. It observes
the successful terminal post after the original cleanup catch and trace finishing.
It copies none of Vitest's handler, cleanup, RPC, or error serialization code.
Waffle owns admission, bounded snapshots, physical receipts, and the distinct final
disposal authorization. [Framework tester trace ownership](framework-tester-trace.md)
describes the contract and its CPU-only verification limits.

## CI release downloads

`tools/ci-release-download.ts` and `tools/ci-bootstrap-tools.ts` adapt bun-wasm
`scripts/ci-release-download.ts` and `scripts/ci-bootstrap-tools.ts` at
`1bf9291451587b9b36786513dba817e855d470cb`. The setup action comes from
`.github/actions/setup-tools/action.yml` at the same revision. The release cache
and Rust cache actions start from bun-wasm `.github/actions/release-downloads/action.yml`
and `.github/actions/rust-build-cache/action.yml` at
`b753bcd1fa4aff3089c304286c248a3da8a6e1e6`.

Waffle changes script paths to `tools/`, keeps the bootstrap installer private,
requires a token for uncached CI release requests, and saves cache snapshots only
after the completed asset inventory grows. The bootstrap restores setup-bun's
`bunx` symlink and safely recreates it when a job provisions Bun again.
The Rust action uses the requested Cargo target key in place of a commit SHA.
This lets two commits with the same build inputs share compiler objects without
uploading a new archive for each commit. sccache still checks each compilation.
The inventory hashes original-URL keys, not temporary signed URLs or credentials.
Warm jobs restore the same snapshot without saving a duplicate. Local non-CI use retains unauthenticated fetching. Binaryen 133, sccache 0.19.0,
wasi-sdk 34, jq 1.8.2, Wasmtime 49.0.3, Bun 1.4.4, the original Node selectors,
relay image archives, program publication inputs, and `@shaulavo/standards`'s
pinned `structure-lint` 0.1.2, `actionlint` 1.7.12, and `cccc` 1.10.2 archives
(pre-populated into the standards archive cache by `tools/ci-standards-tools.ts`)
use this transport. Existing checksums and executable checks remain in their
callers.

`tools/ci-release-cache.ts`, the Wasmtime action, and the coverage tests are
original Waffle adapters. `test:ci` loads the transport and coverage tests through
`packages/waffle/tooling/ci-paths.test.ts`. New remote setup actions require an
explicit download audit. Workflow setup restores the release cache before Bun
or Node installation and saves only a changed complete-asset inventory at the end.
The relay image publish job requires the hosted Ubuntu runner's existing Buildx
instead of installing another moving release. GNU FTP, curl.se, codeload, npm
registry traffic, and GitHub artifact transfers are outside the release endpoint
change.

## Page continuity lock observation

The page bootstrap captures the existing manager methods before importing the cross-tab fixture.
The observer records page-owned continuity requests and candidates for their existing release-time
queries. It makes no request or query of its own and never reads query snapshots. The evaluator's
existing diagnostic reply carries the bounded scalar records. Query association uses evaluator job
identity, not a native request identifier. Every query association remains ambiguous, even for one
job and one candidate. A query does not consume a candidate, since another same-job caller may
have issued it. It cannot identify a holder or prove physical Worker survival.

The captured methods receive their original receivers and arguments, except for the transparent
callback wrapper. That wrapper preserves the callback receiver, arguments, return value and thrown
value. Request and query callers receive the original Promise. Nonthrowing Promise observers add
microtasks and mark observed rejections handled, so this diagnostic is not scheduling-neutral.
It does not change the caller's settlement. Arbitrary error text is omitted because it can contain
workspace tokens; only known error names, the thrown value's type and finite errno survive.
Records contain no lock name, Lock object, callback, runtime capability or query snapshot.
The page and projector retain the first eight records and recent records within the 32-record and
8 KiB limits. Aggregate trimming removes records from the largest page first and preserves each
page's prefix as long as its overall bound permits; dropped counts remain explicit.

## Native page observation sources

`testing/page-runner/inspector-plist.ts` adapts the owner's original bounded binary-plist codec from the November 6, 2026 `bun-inspector-owned-page-dev/wir/plist.ts` diagnostic. Its four-byte framing and binary-plist parsing are retained. Equivalent allocation-free ASCII and surrogate checks replace the original regular expression and ES2024 string helper for the repository lint and ES2023 type target. It is not an Apple or Appium implementation copy.

`inspector-endpoint-receipt.ts` adapts the same original diagnostic family's `bun-inspector-native-helper/adapter/receipt.ts`. It retains exact receipt validation and removes control-mode parsing and the hard-coded device. The sole SafariDriver supplies the selected Simulator ID.

`inspector-stream.ts`, `safari-observer.ts`, `inspector-endpoint.ts`, and `browser-observation.ts` are original adapters. WIR selectors, sender/destination keys and target wrappers follow Appium `appium-remote-debugger` revision `cb98aa8766f71a9baed712ee21e6779d8a812b4e`, `lib/rpc/remote-messages.ts` and `lib/rpc/rpc-message-handler.ts`. Domain events follow WebKit revision `4c54bb31e84b34d1ea49748e55bcdbad1499629a`, `Source/JavaScriptCore/inspector/protocol/Worker.json`, `Network.json`, and `InspectorWorkerAgent.cpp`. These are protocol references, not copied implementations or a claim about installed Safari.

The local transport owns actual writes and both inner and outer Target replies through `HostConsumers`. Missing or refused replies fail command settlement, including startup continuation and shutdown. Boundary-aligned EOF is accepted only during owned socket close; unexpected or truncated EOF remains loss. It reduces events before completing a later received reply. It does not use the old diagnostic controller, pause-on-start, Automation, Inspector application execution, cache mutation, or a second WebDriver session. Worker enable's startup wait is released only by the promptly owned `Worker.initialized` handshake. Native endpoint discovery requires an explicit receipt and existing read-only helper path. The adapter invokes that helper for fresh exact-device metadata, compares the live boot/process/socket binding with the receipt and checks the current socket node. It does not scan private profiles or bundle a helper binary. Exact installed event coverage and ordering against WebDriver completion remain unproved until real execution.

The peer-close boundary in `host-drive.ts` and `browser-observation.ts` is an original adapter.
It follows playwright-core 1.65.2, resolved by `bun.lock`: server `Page` close awaits page
closure in `packages/playwright-core/src/server/page.ts`; WebKit `WKPage.closePage` and
`WKBrowser._onPageProxyDestroyed` calling `WKPage.didClose` in `server/webkit/wkPage.ts`
and `wkBrowser.ts` involve no all-Worker termination join. Since 1.65, page disconnect also
calls `clearWorkers`, which closes each server `Worker` synchronously and emits its `close`
event; that is bookkeeping, not a wait for the Worker's thread to end. The cached
`lib/coreBundle.js` SHA-256 is
`874451b4e7acf90cda4330be42db2259c9e5036c22150f18016f04768434234c`.
These are behavior references. No implementation is copied, and they establish no Safari
Worker termination or physical thread-death proof.

## Binaryen runtime helpers

`browser/net/network.buffer.js` derives from owned Rust plus runtime helper implementation emitted by Binaryen [src/wasm2js.h](https://github.com/WebAssembly/binaryen/blob/version_132/src/wasm2js.h) and [src/tools/wasm2js.cpp](https://github.com/WebAssembly/binaryen/blob/version_132/src/tools/wasm2js.cpp) at `version_132`. This is a generated derivation, separate from Waffle's original loader/ABI adapter. The canonical npm package is `binaryen@132.0.0`, integrity and executable digest pinned in `tooling/network-translator.ts` and the isolated tool lockfile. Bun invokes it explicitly. The native Binaryen 133 program optimizer is unrelated.

The producer adds only a fixed attribution/input-SHA header and `export` before the generated factory. It changes no helper implementation or Wasm bytes. The generated header retains Copyright 2015 WebAssembly Community Group participants from both upstream source headers. It names Binaryen, version and Apache-2.0, pointing to the shipped `LICENSES/Apache-2.0.txt`. The selected npm payload contains an Apache-2.0 LICENSE and no NOTICE file. Provision verification checks that condition and fails for a new NOTICE or license mismatch, requiring an attribution audit. Source and dist copies retain the generated header and license in the prepared archive.

### Ordinary page console observation

`testing/page-runner/console-observation.ts`, `safari-console.ts`, and
`playwright-observer.ts` are original adapters. The Console domain and direct-worker
forwarding use WebKit revision `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`,
`Source/JavaScriptCore/inspector/protocol/Console.json`,
`Source/JavaScriptCore/inspector/agents/InspectorConsoleAgent.cpp`, and
`Source/WebCore/inspector/agents/InspectorWorkerAgent.cpp` as protocol references.
Classification follows the original oracle's Playwright 1.65.2 behavior in
`packages/playwright-core/src/server/webkit/wkPage.ts` and `wkWorkers.ts`.
Page JavaScript errors preserve the pageerror classification. Other errors use the
console type mapping, including direct-worker messages. Optional protocol fields
remain optional. No upstream implementation is copied.

The observer records one bounded error and any observation loss. It sends worker
Console enable before the existing initialization handshake, without awaiting the
worker reply. Its final page reply freezes the observed stream synchronously. This
does not drain independent worker channels. The console controls qualify routing
and short worker lifetimes separately; protocol source alone does not establish
native Safari support or desktop parity. Guest code is not instrumented.

## Upstream ncurses clear

`packages/coreutils/clear/` builds `clear` from pinned upstream `ncurses 6.6`
(`20251230`, `https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz`,
archive SHA-256 `355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11`)
under the `X11-distribute-modifications-variant` license. The upstream paths are `progs/clear.c`,
`progs/clear_cmd.c`, `progs/tty_settings.c`, `ncurses/tinfo/`, `misc/terminfo.src`,
and `COPYING` (SHA-256 `708999f95527e1ffa670c6fce288c6c600cb477dd04afcc1171422b3dd4ee226`).
`packages/coreutils/provenance/clear.source.json` pins the archive, license, and patch
digests, and `packages/coreutils/clear/LICENSE.ncurses` retains the exact
upstream `COPYING` text for `dist/THIRD_PARTY_NOTICES.txt`.

Local changes are limited to one file:

- `packages/coreutils/clear/patches/clear-wasi.patch` edits two upstream files:
  it adds the `xterm-ghostty` alias to the `ghostty` entry in `misc/terminfo.src`
  before `MKfallback.sh` generates `fallback.c` so `TERM=xterm-ghostty` resolves
  without VFS terminfo files, and it adds `check_stdout()` in `progs/clear.c`
  after `-V` and after `clear_cmd(opt_x)` (before evaluating `clear_cmd`'s `ERR`
  return) so closed stdout (`EBADF`) and write errors exit 1 with a `write failed:`
  diagnostic, including when `clear_cmd` emits `E3` without a `clear` capability.

`clear` builds against Waffle's common patched `wasi-libc` profile
(`tools/program-build-tools.ts`, including `<termios.h>` and `tcgetattr`/`tcsetattr`
from `tty.patch`) and links Waffle's shared `waffle-command-cwd.o`
startup object without a private `cwd` or `PWD` hook.

Original adapters: `packages/coreutils/scripts/build-clear.ts` (source verification,
unmodified native `ncurses 6.6` oracle and `tic`/`infocmp` builder, safe same-filesystem
cache publication, and WASI cross-compilation),
`packages/coreutils/scripts/clear-source.test.ts`,
`packages/coreutils/scripts/test-clear.ts`,
`packages/coreutils/tests/clear-wasi.test.ts`, and
`packages/coreutils/provenance/clear.source.json`. No other upstream code is copied.

## WASI Preview 1 command cwd startup

`waffle-computer/wasi-libc` (`waffle` branch, `command-cwd-startup`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts three upstream files from [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (for wasi-sdk 34.0, Apache-2.0 with LLVM Exception / MIT):

- `libc-bottom-half/crt/crt1-command.c`: calls `__waffle_init_command_cwd()` inside Preview 1 `_start` after the single-entry guard and before `__wasm_call_ctors()`. `crt1-reactor.c` stays unchanged.
- `libc-bottom-half/sources/chdir.c`: adds `__wasilibc_set_initial_cwd(char *new_cwd)` under `__wasilibc_cwd_lock`. It installs a heap-allocated path directly without calling `fstatat`, `chdir`, or `__wasilibc_populate_preopens()`, and sets `__wasilibc_cwd_mallocd = 1` so any later `chdir()` frees it cleanly. Putting this function in `chdir.o` pulls `__wasilibc_find_relpath_alloc` into opted-in commands even when they never call `chdir()`.
- `libc-bottom-half/CMakeLists.txt`: compiles the weak default into Preview 1 `libc.a` and builds the opt-in object `lib/wasm32-wasip1/waffle-command-cwd.o` alongside `crt1-command.o`.

Two files created by the patch are original Waffle code:

- `libc-bottom-half/sources/__waffle_command_cwd_default.c`: weak no-op `__waffle_init_command_cwd()` so stock-WASI commands linked against the patched sysroot do not import `runtime_proc.cwd`.
- `libc-bottom-half/crt/waffle-command-cwd.c`: strong `__waffle_init_command_cwd()` that queries `runtime_proc.cwd`, checks that the snapshot is non-empty, absolute, NUL-free, valid UTF-8, and installs it via `__wasilibc_set_initial_cwd()`. Invalid or negative responses exit with `EX_OSERR` (71) before constructors run.

`tools/wasi-command-startup-inventory.ts`, the `commandCwd` and `verifyStandaloneWasiModule` checks in `tools/program-build-tools.ts`, the `--no-inline` startup flags in `tools/program-optimize.ts`, and the C/Rust/reactor startup fixtures under `packages/waffle/tests/fixtures/` are original Waffle adapters. No upstream implementation was copied for them.

## WASI Preview 1 process surface

`waffle-computer/wasi-libc` (`waffle` branch, `process-descriptors`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts these upstream files from [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (for wasi-sdk 34.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, cloudlibc is BSD-2-Clause, musl is MIT):

- `libc-bottom-half/headers/public/__header_fcntl.h`: `O_CLOEXEC` becomes `0x20000000`, a bit that `openat` passes to neither `path_open` fdflags nor oflags.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: through `waffle-v0.4.16`, `open(O_CLOEXEC)` calls `__waffle_fd_cloexec` after the open. This leaves two separate operations on a shared descriptor table. The [open profile](host-abi.md#libc-profile-imports) accepts close-on-exec at descriptor installation.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/fcntl.c`: on Preview 1, `F_GETFD` and `F_SETFD` call `__waffle_fd_cloexec`, and `F_DUPFD` and `F_DUPFD_CLOEXEC` call `__waffle_fd_dupfd` after rejecting a negative minimum. Preview 2 and 3 keep upstream's code.
- `libc-bottom-half/CMakeLists.txt`: compiles the weak defaults into Preview 1 `libc.a` and builds the opt-in object `lib/wasm32-wasip1/waffle-process.o` with `_WASI_EMULATED_SIGNAL`.
- `libc-top-half/CMakeLists.txt`: installs musl's `<sys/wait.h>`, which upstream wasi-libc leaves out, so its `WIFEXITED`, `WEXITSTATUS`, `WIFSIGNALED` and `WTERMSIG` macros are reused unchanged.
- `libc-top-half/musl/include/sys/wait.h`: exposes `wait`, `waitpid`, and `waitid` (`idtype_t`, `P_ALL`, `P_PID`, `P_PGID`, `WEXITED`, `WSTOPPED`, `WCONTINUED`, `WNOWAIT`), keeps `wait3` and `wait4` hidden, and keeps musl's `#include <signal.h>` under the outer POSIX/XOPEN/GNU/BSD guard without requiring `_WASI_EMULATED_SIGNAL`.
- `libc-top-half/musl/include/unistd.h`: declares `getpid` without upstream's deprecation and declares `getppid`. [Fork PR 28](https://github.com/waffle-computer/wasi-libc/pull/28) adds the Preview 1 declaration of `__waffle_fill_stdio` in `waffle-v0.4.15`.
- `libc-top-half/musl/include/signal.h`: declares `kill`.

Original Waffle code for the process profile:

- [Fork PR 30](https://github.com/waffle-computer/wasi-libc/pull/30) adds `libc-bottom-half/headers/private/wasi/waffle_open.h` in `waffle-v0.4.17`. It defines the open hook over `runtime_fs.path_open_mode`. The definition is strong in `libc-bottom-half/crt/waffle-command-cwd.c` and weak in `libc-bottom-half/sources/waffle-process.c`, so either object supplies the same hook and linking both retains one definition. The private `__WAFFLE_OFLAGS_CLOEXEC` flag in `libc-bottom-half/headers/private/wasi/waffle_posix.h` lets `openat.c` request close-on-exec during installation, including on read-only opens.

- `libc-bottom-half/sources/waffle-process.c`: implements `__waffle_fill_stdio` over `runtime_proc.fill_stdio` so runtimes can fill missing standard streams without opening a path. It also defines `pipe`, `pipe2`, `dup`, `dup2`, `dup3`, `__dup3`, `getpid`, `getppid`, `kill`, `wait`, `waitpid`, `waitid`, `posix_spawn`/`posix_spawnp`, and the strong `__waffle_fd_cloexec` and `__waffle_fd_dupfd`, over `runtime_proc.pipe2`, `fd_dup`, `fd_cloexec`, `process_id`, `parent_process_id`, `kill`, `probe_process`, `signal`, `waitid`, `spawn`, `start_status`, `release_start_status`, and `poll`. `wait`, `waitpid`, and `waitid` route exclusively through `runtime_proc.waitid` (zero `wait`/`wait_pid` imports), and `posix_spawn` passes `"observeStart": true` and calls `release_start_status` on every exit path. After a successful non-zero self-`kill`, it checks for a fatal signal (`RP_SIGNAL_CHECK_FATAL`) and invokes `waffle-signal.c`'s hidden `__waffle_signal_dispatch()` so deliverable handled signals run before `kill` returns. It encodes wait statuses in the Linux layout that musl's macros decode.
- `libc-bottom-half/sources/__waffle_process_default.c`: weak `__waffle_fd_cloexec` and `__waffle_fd_dupfd` with upstream's Preview 1 behaviour, so guests without the object import nothing from `runtime_proc`.
- `libc-bottom-half/headers/private/wasi/waffle_process.h`: the private prototypes the two share with `fcntl.c` and `openat.c`.

musl's syscall wrappers in `src/unistd` and `src/process` were not copied; Waffle's definitions call the kernel imports directly, and `kill` and `waitpid` combine several. The fixtures `packages/waffle/tests/fixtures/libc-process.c` and `libc-cloexec-stock.c` are original Waffle tests; they run on Waffle Workers through `packages/waffle/tests/libc-fixture-browser-runner.ts`.
## WASI Preview 1 POSIX wiring

`waffle-computer/wasi-libc` (`waffle` branch, `posix-wiring`, pinned by `packages/waffle/scripts/wasi-libc.json`) adapts these upstream files from [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (for wasi-sdk 34.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, cloudlibc is BSD-2-Clause, musl is MIT):

- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: on Preview 1, an access mode of 0 becomes `O_RDONLY`. Linux code assumes `O_RDONLY` is 0 and passes no access bits for a read-only open; upstream rejects that with `EINVAL`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/fcntl.c`: on Preview 1, `F_GETLK`, `F_SETLK` and `F_SETLKW` call `__waffle_fd_lock` instead of failing with `ENOTSUP`.
- `libc-bottom-half/CMakeLists.txt`: compiles the original `libc.a` units below into Preview 1 `libc.a` and builds `waffle-locks.o` as an installed startup object beside `waffle-process.o`.
- `libc-top-half/CMakeLists.txt`: installs musl's `<grp.h>`, `<paths.h>`, `<syslog.h>` and `<sys/syslog.h>`, which upstream wasi-libc leaves out, and compiles musl's `syslog.c`. `<paths.h>` is unchanged musl.
- `libc-top-half/musl/include/grp.h`: hides `fgetgrent` and `putgrent`, which read and write group files Waffle does not have.
- `libc-top-half/musl/include/time.h`: declares `tzset`, `tzname`, `daylight` and `timezone`.
- `libc-top-half/musl/include/unistd.h`: declares `chown`, `fchown`, `lchown` and `fchownat` so portable callers compile.
- `libc-top-half/musl/src/time/__tz.c`: upstream wasi-libc compiles out musl's timezone loader and only has UTC. The patch defines `tzname` as `{"UTC", "UTC"}`, `daylight` and `timezone` as 0, and an empty `tzset`.
- `libc-top-half/musl/src/misc/syslog.c`: without a syslog daemon there is no socket to send to, so every message takes musl's undelivered path. `LOG_CONS` writes to `/dev/console` and `LOG_PERROR` copies the message to stderr in musl's format. `LOG_PID` uses `getpid` through a weak reference and omits the pid when nothing provides it. Locks use wasi-libc's `WEAK_LOCK`.

These files created by the patch are original Waffle code:

- `libc-bottom-half/sources/waffle_group.c`: a minimal lookup stub, not a group database. It knows one fixed group, gid 1000 named `user`, with no supplementary members, and reads no files. `getgrgid`, `getgrnam`, their `_r` forms, `getgrent`, `setgrent`, `endgrent` and `getgrouplist` answer from it. `setgroups` and `initgroups` fail with `EPERM`, as for any unprivileged Linux user. The principal's ids move to one shared definition when `stat` reports inode owners.
- `libc-bottom-half/headers/private/wasi/waffle_locks.h`, `libc-bottom-half/sources/__waffle_locks_default.c` and `libc-bottom-half/sources/flock.c`: the lock hooks `__waffle_fd_lock` and `__waffle_flock`, their weak `ENOTSUP` defaults, and `flock`, which upstream does not build. Without `waffle-locks.o` a program keeps upstream's `ENOTSUP` for record locks, gets `ENOTSUP` from `flock`, and imports nothing from `runtime_fs`.
- `libc-bottom-half/sources/waffle-locks.c`: the opt-in object. It calls `runtime_fs.fd_lock` and `runtime_fs.fd_flock` (see [Advisory file locks](host-abi.md#advisory-file-locks)) and, as on Linux, leaves a free `F_GETLK` range unchanged except for `l_type`.
- `libc-bottom-half/sources/waffle_chown.c`: `stat` does not report owners yet, so `chown`, `fchown`, `lchown` and `fchownat` fail with `ENOSYS`. `fchownat` first rejects flag bits other than `AT_SYMLINK_NOFOLLOW` with `EINVAL`, as Linux does.

The fixture `packages/waffle/tests/fixtures/libc-posix-wiring.c`, its shared helpers in `libc-fixture.h` and the runner `packages/waffle/tests/libc-fixture-browser-runner.ts` are original Waffle tests.

## POSIX signals in the shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `signals`, pinned by `packages/waffle/scripts/wasi-libc.json`) changes [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (for wasi-sdk 34.0; wasi-libc is Apache-2.0 with LLVM Exception / MIT, its musl tree MIT).

Adapted upstream files:

- `libc-top-half/musl/include/{signal.h,unistd.h}`: drops the `_WASI_EMULATED_SIGNAL` `#error` and declares `sigaction`, `sigprocmask`, `pthread_sigmask`, `sigpending`, `sigsuspend`, `pause`, the `sigset_t` helpers, `siginfo_t` and `struct sigaction` for wasm32. `SIG_HOLD` and `sigevent` stay unavailable. In `waffle-v0.4.15`, [fork PR 27](https://github.com/waffle-computer/wasi-libc/pull/27) casts 0, -2, and -1 to the handler type for `SIG_DFL`, `SIG_IGN`, and `SIG_ERR`, respectively. This leaves table slot 1 free for a real handler.
- `libc-top-half/musl/arch/wasm32/bits/signal.h`: drops the same gate and defines musl's generic `SA_*` flag values.
- `libc-bottom-half/headers/public/__typedef_sigset_t.h`: musl's `sigset_t` layout in place of wasi-libc's `unsigned char` placeholder.
- `libc-top-half/musl/src/include/signal.h` and `src/internal/locale_impl.h`: remove the WASI guards around `__sigaction` and the hidden `__lctrans_cur`, which musl's `psignal` and `strsignal` need.
- `libc-top-half/musl/src/signal/psignal.c`: removes wasi-libc's `stderr` override, since `psignal` now builds as upstream musl wrote it.
- `libc-top-half/CMakeLists.txt`: compiles musl's `src/signal/{psignal,sigaddset,sigdelset,sigemptyset,sigfillset,sigismember,signal,sigprocmask}.c` and `src/string/strsignal.c` into `libc.a`. These sources are compiled from the pinned archive, not copied into this repository; only the three below change.
- `libc-top-half/musl/src/signal/{sigaddset,sigdelset,sigfillset}.c`: musl reserves signals 32 to 34 for its threads implementation; Waffle reserves only 32 and 33, and 34 is its `SIGRTMIN`. `sigaddset` and `sigdelset` accept 34, and `sigfillset` includes it.
- `libc-bottom-half/CMakeLists.txt` and `libc-bottom-half/signal/CMakeLists.txt`: build `sources/{waffle-abort.c,waffle-signal-ops.c,waffle-signal-dispatch.c,waffle-signal.c}` into `libc.a`, and `libwasi-emulated-signal.a` from an empty unit. The patch deletes wasi-libc's emulation in `libc-bottom-half/signal/signal.c`.
- `libc-bottom-half/sources/abort.c`: calls the weak `__waffle_abort` hook before trapping.
- `libc-bottom-half/cloudlibc/src/libc/{unistd/write.c,sys/uio/writev.c}`: call weak `__waffle_fork_check_pipe_landing(EPIPE)` on broken-pipe writes in Phase 1 fork child mode; `read`/`readv`/`ioctl` keep upstream behaviour with zero C-side signal dispatch hooks.

Original Waffle files:

- `libc-bottom-half/sources/waffle-abort.c`: `__waffle_abort` raises `SIGABRT` and then calls `runtime_proc.signal(SIGABRT, RP_SIGNAL_ABORT)`, which ends the process by `SIGABRT` without reading the handler, disposition or mask. It imports nothing else, so `abort()`-only commands never pull the signal dispatch export or `signal_mask`.
- `libc-bottom-half/headers/private/wasi/waffle_signal_modes.h`: the `runtime_proc.signal` mode numbers (`RP_SIGNAL_*`), shared by the signal, abort and fork sources.
- `libc-bottom-half/sources/waffle-signal-ops.c`: `pthread_sigmask`, `sigpending`, `raise`, `sigsuspend`, and `pause` over `runtime_proc.{signal,signal_mask,signal_pending,sigsuspend}` without pulling `claim_signal` or the dispatch export.
- `libc-bottom-half/sources/waffle-signal-dispatch.c`: exports `int32_t __waffle_signal_dispatch(void)` in its own archive member, anchored only when `sigaction()` or `signal()` is linked (`--gc-sections` clean).
- `libc-bottom-half/sources/waffle-signal.c`: linearizable `sigaction` (`actions[_NSIG]` + `action_set[_NSIG]` under `sigaction_lock` and `RP_SIGNAL_CRITICAL_ENTER/EXIT` with full `(actions[sig], action_set[sig])` rollback on kernel error), host-invoked `__waffle_signal_dispatch_impl` reading 24-byte `waffle_raw_siginfo` from `runtime_proc.claim_signal` and returning `RP_DISPATCH_RAN | RP_DISPATCH_SA_RESTART`, `SA_NOCLDSTOP`/`SA_NOCLDWAIT` encoding on `SIGCHLD`, `RP_SIGMASK_NO_DISPATCH` prelude/epilogue mask updates, defensive null/sentinel handler guards, fork `+1` landing checks via weak `__waffle_fork_longjmp`, and hidden `__waffle_signal_defer_{enter,exit}` hooks for heap-buffered `sendmsg`/`recvmsg` cleanup.
- `libc-bottom-half/signal/empty.c`: an empty unit, so `-lwasi-emulated-signal` keeps resolving.
- `libc-bottom-half/crt/waffle-command-cwd.c`, added by `command-cwd-startup.patch`: a hidden, unread pointer to `__waffle_abort`, so every program linked with `waffle-command-cwd.o` pulls in `waffle-abort.o` and resolves `abort()`'s hook without exporting `__waffle_signal_dispatch`.

The original WASI adapter in `packages/coreutils/crates/tee/src/signal.rs` passes and returns handler values as `usize`. The two sentinels cannot be called. Waffle checks that the maximum length of each static command table leaves the two highest wasm32 indices unused, before and after optimization and after Wafflify. The mixed C and Rust test in `tools/fixtures/tee-signal.{c,rs}` checks the adapter against the installed header.

`tests/fixtures/signal-guest.c`, `tests/fixtures/abort-guest.c` and the `runtimeProc` checks in `tools/program-build-tools.ts` are original Waffle code.

## Shared libc file modes

`waffle-computer/wasi-libc` (`waffle` branch, `posix-modes`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-wiring` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h`: adds `to_public_stat_ext`, which fills `st_mode` permission bits, `st_uid`/`st_gid`, and (when `__WAFFLE_FILESTAT_EXT_BLOCKS` is set) `st_blocks` and `st_blksize = 4096` from Waffle's 96-byte extended filestat, and `st_rdev` when `__WAFFLE_FILESTAT_EXT_RDEV` is set. From tag `waffle-v0.4.9` (fork pull request 15) it reports `S_IFIFO` when `__WAFFLE_FILESTAT_EXT_FIFO` is set, because Preview 1 has no FIFO filetype; `headers/private/wasi/waffle_posix.h` defines the flag. The upstream conversion is unchanged.
- `libc-bottom-half/cloudlibc/src/libc/sys/stat/{fstat.c,fstatat.c}`: call the extended-filestat hook first and fall back to Preview 1's `fd_filestat_get` and `path_filestat_get` when it is absent or returns `ENOSYS`.
- `libc-bottom-half/cloudlibc/src/libc/unistd/faccessat.c`: keeps upstream `amode`/`flag` validation (`AT_EACCESS` accepted, unknown flags `EINVAL`), calls `__waffle_path_access_hook` on Preview 1 when present, and falls back to Preview 1 only when the hook is absent or returns `ENOSYS`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c` and `libc-bottom-half/cloudlibc/src/libc/sys/stat/mkdirat.c`: add `__waffle_nocwd_openat_mode` and `__waffle_nocwd_mkdirat_mode`, which send the mode through the creation hooks. From tag `waffle-v0.4.10` (fork pull request 17) the open hook's answer is final, `ENOSYS` included, and libc calls Preview 1's `path_open` only when the hook is not linked or the open needs nothing from it. `mkdirat` still falls back to Preview 1's `path_create_directory` on `ENOSYS`.
- `libc-bottom-half/sources/posix.c`: `open` reads its mode argument for `O_CREAT` (`__wasilibc_open_nomode`, used by `fopen`, creates with `0666`), `mkdir` passes its mode, and `chmod` goes through the cwd-relative `fchmodat`; the upstream `ENOSYS` stubs for `chmod`, `fchmod` and `fchmodat` are removed.
- `libc-bottom-half/sources/at_fdcwd.c`: `openat` and `mkdirat` carry their mode, and `fchmodat` resolves `AT_FDCWD` like the other `*at` calls.
- `libc-bottom-half/CMakeLists.txt` and `libc-top-half/CMakeLists.txt`: build the new units and musl's `src/temp` sources, and stop removing `pwd.h` from the installed headers (`posix-wiring.patch` already installs `paths.h`).
- `libc-top-half/musl/include/{stdlib.h,sys/stat.h,unistd.h}`: expose `mkstemp`, `mkostemp`, `mkdtemp`, `mkstemps`, `mkostemps`, `mktemp`, `umask` and `getuid`/`geteuid`/`getgid`/`getegid` on WASI. `setuid` and the other identity setters stay hidden.
- `libc-top-half/musl/src/temp/__randname.c`: draws the six template characters from `random_get` instead of the clock and thread id, and returns zero with `errno` set when `random_get` fails.
- `libc-top-half/musl/src/temp/{mkostemps,mkdtemp,mktemp}.c`: stop retrying when `__randname` fails; `mkostemps` and `mkdtemp` restore the template and return the error, and `mktemp` empties the template as on any other failure. The 100-attempt `EEXIST` retry loop is upstream's.

Unchanged musl sources compiled from the same tree: `src/temp/{mkostemp,mkstemp,mkstemps}.c`, and the `include/pwd.h` header.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h`: the extended filestat record and the profile hook declarations. The hooks are weak in `libc.a`, so a plain link resolves none of them and imports Preview 1 alone.
- `libc-bottom-half/sources/waffle_modes.c`: `umask` through the umask hook; without it, `umask` returns `022` and changes nothing.
- `libc-bottom-half/sources/waffle_chmod.c`: `fchmod` and the cwd-free `fchmodat` through the set-mode hooks; without them they fail with `ENOSYS`.
- `libc-bottom-half/sources/waffle_identity.c`: `getuid` and friends, `getpwuid`, `getpwnam`, their `_r` variants and `getpwent` for the single virtual principal (uid and gid 1000, name `user`, home from `HOME`). The `_r` variants copy every string into the caller's buffer and return `ERANGE` when it is too small.
- Additions to `crt/waffle-command-cwd.c`: the strong hook definitions over the `runtime_fs` [libc profile imports](host-abi.md#libc-profile-imports), including length-checked 96-byte `fd_filestat_ext`/`path_filestat_ext` and `path_access`.

`packages/waffle/tests/fixtures/posix-modes-guest.c`, its expected output and runners are original test code.

## Kernel working directory in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `kernel-cwd`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-modes` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/sources/getcwd.c`: adds `__waffle_kernel_cwd_active()` (lazy one-time capability probe against `__waffle_getcwd_hook`), `__waffle_getcwd_dup()`, and `__waffle_userspace_cwd`, routing `getcwd` through `__waffle_getcwd_hook` (supporting both caller-provided buffers and `NULL` dynamic allocation with `ERANGE` retry) and falling back to upstream `__wasilibc_cwd` when the hook is unlinked, returns `ENOSYS`, or userspace `chdir` took over under a scoped preopen.
- `libc-bottom-half/sources/chdir.c`: routes `chdir` through `__waffle_chdir_hook` when a `/` preopen is present (falling back on `ENOSYS` or scoped preopens), adds `fchdir` over `__waffle_fchdir_hook`, updates `__wasilibc_find_relpath_alloc` to query live kernel cwd while still returning a real preopen descriptor (`>= 0`) or `-1`, and adds internal `__waffle_find_relpath_alloc` so `posix.c` passes `AT_FDCWD` directly when kernel cwd is active and a `/` preopen exists.
- `libc-bottom-half/sources/posix.c`: calls weak `__waffle_find_relpath_alloc` in `find_relpath2` before `__wasilibc_find_relpath_alloc`.
- `libc-top-half/musl/include/unistd.h`: exposes `int fchdir(int);` on WASI.

Original Waffle additions:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` and `libc-bottom-half/crt/waffle-command-cwd.c`: weak hook declarations and strong definitions for `__waffle_chdir_hook`, `__waffle_fchdir_hook` and `__waffle_getcwd_hook` over `runtime_fs.{chdir,fchdir,getcwd}`.

## Shared libc process groups

`waffle-computer/wasi-libc` (`waffle` branch, `process-groups`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `kernel-cwd` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-top-half/musl/include/signal.h`: exposes `killpg(pid_t, int)` under `_XOPEN_SOURCE || _BSD_SOURCE || _GNU_SOURCE`.
- `libc-top-half/musl/include/unistd.h`: exposes `getpgrp`, `getpgid`, `setpgid`, `setsid` and `getsid` alongside `getpid` and `getppid`.

Original Waffle code:

- `libc-bottom-half/sources/waffle-process.c` (added by `process-descriptors.patch`): extends `kill(pid_t, int)` to route `pid == 0` and `pid < -1` through `runtime_proc.kill_group` (returning `ENOSYS` for `-1` and `ESRCH` for `INT_MIN`), dispatches fatal/handled self-group signals before returning, and adds `killpg`, `setsid`, `setpgid`, `getpgid`, `getsid` and `getpgrp` over `runtime_proc`.

`packages/waffle/tests/fixtures/process-groups-guest.c` and `packages/waffle/tests/process-groups-libc.test.ts` are original test code.

## Shared libc TTY and PTY support

`waffle-computer/wasi-libc` (`waffle` branch, `tty`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `process-groups` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_fcntl.h` and `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: defines `O_NOCTTY` (`0x40000000`) and passes `__WAFFLE_OFLAGS_NOCTTY` (`16`) through `__waffle_path_open_hook`. The hook's answer is final, `ENOSYS` included; libc calls Preview 1 `__wasi_path_open` only when the hook is not linked or the open needs nothing from it.
- `libc-bottom-half/headers/public/__header_sys_ioctl.h` and `libc-bottom-half/cloudlibc/src/libc/sys/ioctl/ioctl.c`: defines `struct winsize` and Linux generic TTY ioctl constants alongside WASI `FIONREAD = 1` / `FIONBIO = 2`, dispatches TTY ioctls through weak `__waffle_tty_ioctl_hook`, translates `TIOCGPTPEER` flags, and falls back to stock WASI `FIONREAD` on `ENOTTY`/`ENOSYS`.
- `libc-top-half/CMakeLists.txt` and `libc-top-half/musl/include/{pty.h,stdlib.h,unistd.h}`: installs unmodified musl `termios.h`, `sys/termios.h` and `arch/generic/bits/termios.h`, compiles unmodified musl `src/termios/{cf*,tc*}.c` and `src/unistd/ctermid.c`, exposes `openpty` and `login_tty` in `<pty.h>` (leaving `forkpty` omitted), and exposes `posix_openpt`, `grantpt`, `unlockpt`, `ptsname(_r)`, `ttyname(_r)`, `tcgetpgrp` and `tcsetpgrp`.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_tty.h`, `libc-bottom-half/sources/waffle-tty.c` and `libc-bottom-half/sources/waffle-tty-hooks.c` (plus hidden link pointers in `crt/waffle-command-cwd.c` and `sources/waffle-process.c`): weak/strong `runtime_proc.tty_*` hooks and POSIX wrappers (`posix_openpt`, `grantpt`, `unlockpt`, `ptsname(_r)`, `ttyname(_r)`, `tcgetpgrp`, `tcsetpgrp`, `tcdrain`, `tcgetwinsize`, `tcsetwinsize`, `openpty`, `login_tty`).

## POSIX spawn and exec in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `posix-spawn-exec`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `tty` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl files MIT).

Adapted upstream files:

- `libc-top-half/CMakeLists.txt`: installs musl's `<spawn.h>` and compiles musl's `execl.c`, `execle.c`, `execlp.c`, `execv.c`, `posix_spawnattr_*.c` and `posix_spawn_file_actions_*.c` (plus `posix_spawn_file_actions_addclosefrom.c`) into `libc.a`. None of these units import `runtime_proc`.
- `libc-top-half/musl/include/spawn.h`: [fork PR 29](https://github.com/waffle-computer/wasi-libc/pull/29) declares `__waffle_spawnp_with_path` for both Preview 1 profiles in `waffle-v0.4.16`. The header also adds `posix_spawn_file_actions_addclosefrom_np` under `_BSD_SOURCE || _GNU_SOURCE` and keeps scheduling attribute declarations guarded under `__wasilibc_unmodified_upstream`.
- `libc-top-half/musl/include/unistd.h`: exposes `execve`, `execv`, `execle`, `execl`, `execvp` and `execlp` while keeping `fork`, `_Fork` and `fexecve` guarded.
- `libc-top-half/musl/src/process/fdop.h`: adds `FDOP_CLOSEFROM` (`6`) and guards musl's internal `__libc_malloc`/`__libc_free` macros so wasi-libc uses `dlmalloc`.
- `libc-top-half/musl/src/process/execv.c`: reads `environ` instead of `__environ` so wasi-libc's eager environment constructor initializes it.

Original Waffle additions:

- `libc-top-half/musl/src/process/posix_spawn_file_actions_addclosefrom.c`: records `FDOP_CLOSEFROM` in musl's `fdop` action list.
- `libc-bottom-half/sources/waffle-process.c` implements `posix_spawn`, `posix_spawnp`,
  `__waffle_spawnp_with_path`, `execve` and `execvp`. The spawn calls use the same
  `runtime_proc.spawn` request with exact descriptor staging, file actions and signal
  attributes. They wait for startup through `start_status` and `poll`, release the startup
  result and reap failed children through `waitid`. For bare names, `posix_spawnp` sends the
  caller's search path and `__waffle_spawnp_with_path` sends the supplied path in the same
  `searchPath` field. This lets a caller choose a search path without changing its own
  environment. `execvp` tries each candidate in libc through `execve`.

## Opt-in fork profile in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `fork-profile`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-spawn-exec` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/CMakeLists.txt`: compiles `sources/waffle-fork.c` with `-fvisibility=default -fno-lto -O2 -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false` and installs `lib/wasm32-wasip1/waffle-fork.o` alongside the other opt-in startup objects.
- `libc-bottom-half/cloudlibc/src/libc/stdlib/_Exit.c`: invokes the weak `__waffle_fork_try_exit(status)` hook before `__wasi_proc_exit(status)` so child-mode `_exit`/`_Exit` calls land back in the parent instead of calling Preview 1 `proc_exit`.
- `libc-top-half/musl/include/unistd.h`: under `#elif defined(_WAFFLE_FORK_PROFILE)`, enforces `#if !defined(__wasm_exception_handling__) || !defined(__WASM_EXCEPTIONS__)`, includes `<setjmp.h>`, declares `__waffle_fork_jb[2]`, `__waffle_fork_jb_free` and `__waffle_fork(int)`, and defines the single-call `fork()` GNU statement-expression macro with `__extension__`.

Original Waffle additions:

- `libc-bottom-half/headers/private/wasi/waffle_fork.h`: weak hook declarations (strong when `__WAFFLE_FORK_HOOKS_DEFINED` is set) for `__waffle_fork_longjmp`, `__waffle_fork_try_exit` and `__waffle_fork_is_child`.
- `libc-bottom-half/sources/waffle-fork.c`: implements `__waffle_fork_jb[2]`, `__waffle_fork_jb_free`, `__waffle_fork(int landed)`, `__waffle_fork_longjmp`, `__waffle_fork_try_exit`, `__waffle_fork_is_child`, and a hidden reference to `__waffle_abort` over `runtime_proc.{fork_begin,fork_exit,fork_restore}`.
- `libc-bottom-half/sources/waffle-process.c` (added by `process-descriptors.patch`): routes child-mode `kill(pid, sig)` for `pid == 0` or `pid == getpid()` through `raise(sig)` (returning `0` for signal `0`, `EINVAL` for invalid signals, and `EPERM` for other targets), and calls weak `__waffle_fork_longjmp()` immediately when `execve` receives `+1`.

`packages/waffle/tests/fixtures/libc-fork-s2q.c`, `libc-fork-start-command.c`, `packages/waffle/tests/fork-libc.test.ts`, `packages/waffle/tests/fork-libc-browser-runner.ts` and the `forkProfile` checks in `tools/program-build-tools.ts` are original Waffle code.

## POSIX sockets in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `sockets`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `fork-profile` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/headers/public/__struct_sockaddr_un.h`: adds `char sun_path[108]` to `struct sockaddr_un`.
- `libc-bottom-half/headers/public/__struct_sockaddr_storage.h`: widens `struct sockaddr_storage` to 128 bytes so it holds `sockaddr_un`, `sockaddr_in`, and `sockaddr_in6`.
- `libc-bottom-half/headers/public/__header_sys_socket.h` and `libc-top-half/musl/include/sys/socket.h`: expose POSIX socket constants (`MSG_DONTWAIT`, `MSG_NOSIGNAL`, `SOL_IP`/`SOL_TCP`/`SOL_UDP`/`SOL_IPV6`, `SOMAXCONN`, `SO_*`, `PF_UNIX`/`PF_LOCAL`/`AF_LOCAL`) and prototypes (`socket`, `socketpair`, `bind`, `listen`, `connect`, `getsockname`, `getpeername`, `setsockopt`, `sendto`, `recvfrom`, `sendmsg`, `recvmsg`) under `__wasip1__` while preserving WASI `SOCK_STREAM = 6`, `SHUT_RD = 1`, `MSG_PEEK = 1`, and `MSG_WAITALL = 2`.
- `libc-bottom-half/sources/accept-wasip1.c` and `libc-bottom-half/cloudlibc/src/libc/sys/socket/{getsockopt,recv,send,shutdown}.c`: mark the Preview 1 functions `__attribute__((__weak__))` so stock links continue calling `__wasi_sock_*` directly while `waffle-sockets.o` overrides them cleanly.
- `libc-bottom-half/CMakeLists.txt`: compiles `sources/__waffle_sockets_default.c` into Preview 1 `libc.a`, compiles `sources/waffle-sockets.c` with `-fvisibility=default -fno-lto -ffunction-sections`, and installs `lib/wasm32-wasip1/waffle-sockets.o`.

Original Waffle additions:

- `libc-bottom-half/sources/__waffle_sockets_default.c`: weak `ENOSYS`/`EOPNOTSUPP` defaults in `libc.a` for the 12 non-Preview-1 POSIX socket functions so pure WASI and Wasmtime binaries emit zero `runtime_net` imports.
- `libc-bottom-half/sources/waffle-sockets.c`: opt-in `waffle-sockets.o` translating C `sockaddr_in`/`sockaddr_in6`/`sockaddr_un`, `SOCK_STREAM (6) <-> wire (1)`, `SOL_SOCKET (0x7fffffff) <-> wire (1)`, `SO_TYPE -> SOCK_STREAM (6)`, and `sendmsg`/`recvmsg` (rejecting `msg_controllen > 0` with `EOPNOTSUPP`) over the 13 `runtime_net.*` host imports, with compile-time `_Static_assert`s covering layouts, alignment, and constants.

`packages/waffle/tests/fixtures/libc-sockets.c`, `libc-sockets-stock.c`, and `packages/waffle/tests/sockets-libc.test.ts` are original Waffle code.

## POSIX resolver and timer stubs in shared libc

`waffle-computer/wasi-libc` (`waffle` branch, `posix-net-timers`, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `sockets` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; musl MIT). Socket headers and weak socket defaults live in `sockets`.

Adapted upstream files:

- `libc-bottom-half/CMakeLists.txt`: compiles `sources/waffle-timers.c` (`-ffunction-sections`) and `sources/waffle_netdb_stubs.c` into WASI Preview 1 `libc.a` (retiring the stub `waffle_alarm.c`) and compiles `waffle-process.c` with `-ffunction-sections`.
- `libc-bottom-half/cloudlibc/src/libc/time/clock_nanosleep.c`: calls weak `__waffle_clock_nanosleep_hook` when linked via `waffle-process.o`, falling back to Preview 1 `poll_oneoff` on stock WASI links or `ENOSYS`.
- `libc-bottom-half/cloudlibc/src/libc/unistd/sleep.c`: returns whole `rem.tv_sec` when `nanosleep` fails with `EINTR` (matching Linux glibc/musl).
- `libc-top-half/CMakeLists.txt`: stops removing `musl/include/netdb.h` from Preview 1 targets and compiles unmodified musl `musl/src/network/gai_strerror.c` and `musl/src/network/hstrerror.c` into `libc.a`.
- `libc-top-half/musl/include/netdb.h`: exposes `extern _Thread_local int h_errno` on `__wasip1__` (matching `<errno.h>`).
- `libc-top-half/musl/include/sys/time.h`: exposes `ITIMER_REAL`, `ITIMER_VIRTUAL`, `ITIMER_PROF`, `struct itimerval`, `getitimer`, and `setitimer` under `#if defined(__wasilibc_unmodified_upstream) || defined(__wasip1__)`.
- `libc-top-half/musl/include/time.h` and `signal.h`: expose `struct sigevent`, `SIGEV_*`, `TIMER_ABSTIME`, `SI_TIMER`, and `timer_create`/`timer_settime`/`timer_gettime`/`timer_getoverrun`/`timer_delete` under `__wasip1__`.
- `libc-top-half/musl/include/unistd.h`: declares `unsigned alarm(unsigned)` under `#if defined(__wasilibc_unmodified_upstream) || defined(__wasip1__)`.

Original Waffle additions:

- `libc-bottom-half/sources/waffle-timers.c`: implements `alarm`, `getitimer`, `setitimer`, `timer_create`, `timer_settime`, `timer_gettime`, `timer_getoverrun`, and `timer_delete` over `runtime_proc.{itimer_get,itimer_set,timer_create,timer_settime,timer_gettime,timer_getoverrun,timer_delete}` (`-ffunction-sections` so unused timer calls emit zero imports).
- `libc-bottom-half/sources/waffle-signal.c` and `sources/waffle-process.c`: populate `si_timerid`/`si_overrun`/`si_value.sival_int` on `SI_TIMER (-2)` and define `__waffle_clock_nanosleep_hook` over `runtime_proc.clock_nanosleep`.
- `libc-bottom-half/sources/waffle_netdb_stubs.c`: defines `_Thread_local int h_errno`, returns `EAI_SYSTEM` with `ENOSYS` from `getaddrinfo`/`getnameinfo`, makes `freeaddrinfo` a no-op, sets `h_errno = NO_RECOVERY` and returns `NULL` from `gethostbyname`/`gethostbyaddr`, and returns `NULL` from `getservbyname`/`getservbyport`. Zero host imports are added.
## UDP sockets and the musl resolver in waffle-sockets.o

`waffle-computer/wasi-libc` tag `waffle-v0.4.5` (`waffle` branch, fork pull requests 7 and 8, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `sockets` and `posix-net-timers` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, which vendors musl 1.2.6 (Apache-2.0 with LLVM Exception / MIT; musl MIT). Programs get it only by linking `waffle-sockets.o`; CPython does, through `packages/python/scripts/build-python.ts`.

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_sys_socket.h`: `MSG_TRUNC` becomes `0x20`, the wire flag, instead of WASI's `RECV_DATA_TRUNCATED`; adds `SO_BROADCAST` (`6`).
- `libc-top-half/musl/src/network/res_msend.c`: closes descriptors with `close()` instead of `__syscall(SYS_close)` and leaves out the TCP Fast Open branch.
- `libc-top-half/musl/src/network/{lookup_ipliteral,lookup_name,getnameinfo}.c`: scoped IPv6 literals and `getnameinfo` use numeric scope ids only, so `if_nametoindex` and `if_indextoname` stay out.
- `libc-top-half/musl/src/network/freeaddrinfo.c`: uses WASI's `WEAK_LOCK`/`WEAK_UNLOCK`.
- `libc-top-half/musl/include/netdb.h`: the `const` attribute applies only to `__h_errno_location`, not to the Preview 1 `h_errno` variable.
- `libc-top-half/musl/src/include/errno.h`: under `__waffle_relocatable_object`, `errno` goes through `__errno_location()`, because `wasm-ld -r` rejects thread-local accesses to symbols the object does not define.
- `libc-top-half/CMakeLists.txt`: builds `getaddrinfo`, `freeaddrinfo`, `getnameinfo`, `gethostbyname{,2}{,_r}`, `gethostbyaddr{,_r}`, `getservbyname{,_r}`, `getservbyport{,_r}`, the `res_*`, `dn_*` and `ns_*` calls and their shared lookup, `resolv.conf` and DNS parsing helpers as one object library with `-ffunction-sections -fdata-sections`, and installs `<resolv.h>` on Preview 1.
- `libc-bottom-half/CMakeLists.txt`: links `waffle-sockets.o` with `wasm-ld -r` from `waffle-sockets.c` and the resolver objects, so a final `--gc-sections` link keeps only what the program reaches, and moves `h_errno` into `libc.a` as `waffle_h_errno.c`.
- `libc-bottom-half/sources/waffle_netdb_stubs.c`: the `EAI_SYSTEM`/`ENOSYS`/`NO_RECOVERY` stubs stay in `libc.a` for stock links but become weak, so `waffle-sockets.o`'s resolver wins in any link order.

Original Waffle additions:

- `libc-bottom-half/sources/waffle-sockets.c`: `SOCK_DGRAM` over `runtime_net.sendto` and `runtime_net.recvfrom`; `sendmsg` with `msg_name` and `recvmsg` with the source and `MSG_TRUNC` in `msg_flags`; `connect` with `AF_UNSPEC` drops a UDP association; `sendmsg` refuses a datagram larger than any UDP payload with `EMSGSIZE`.
- `libc-bottom-half/sources/waffle_h_errno.c`: the thread-local `h_errno` and `__h_errno_location()`.
- `libc-top-half/musl/src/include/netdb.h`: under `__waffle_relocatable_object`, `h_errno` goes through `__h_errno_location()`.

## Spawn scheduler flags and the pthread_atfork walk

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 9, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `posix-spawn-exec` and `fork-profile` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/include/spawn.h`: `POSIX_SPAWN_SETSCHEDPARAM` and `POSIX_SPAWN_SETSCHEDULER` move inside the guard that already hid `posix_spawnattr_{get,set}sched{policy,param}`. A program that tests the macros, such as CPython's `posixmodule.c`, then takes its no-scheduler branch instead of calling undeclared functions.
- `libc-top-half/musl/src/process/posix_spawnattr_setflags.c`: on Preview 1 the two scheduler bits are unknown flags and fail `EINVAL`.
- `libc-top-half/musl/src/thread/wasi-threads/pthread_atfork.c`: each pass walks the handler list from a fork-local cursor instead of moving the shared head, so a nonlocal jump out of `fork()` cannot make the next `fork()` skip newer prepare handlers. It takes `lock.h`'s `STRONG_LOCK`, a real lock on `wasm32-wasip1-threads`, from prepare to completion, even with no handler registered.

Original Waffle code changed: `libc-bottom-half/sources/waffle-process.c` rejects only `POSIX_SPAWN_SETPGROUP` and `POSIX_SPAWN_SETSID` with `ENOSYS`.

## Continuation fork in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 10, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on the `pthread_atfork` walk against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/src/thread/wasi-threads/pthread_atfork.c` and `musl/src/internal/libc.h`: musl's single `__fork_handler(int)` becomes `__fork_prepare`, which returns the newest handler it ran, `__fork_unlock`, and `__fork_complete`, which runs parent or child handlers oldest first up to that handler. The registry lock is released before any parent or child handler runs, and a handler registered during `fork()` waits for the next one.
- `libc-top-half/CMakeLists.txt`: builds `pthread_atfork` into `libc.a` on both Preview 1 targets.
- `libc-bottom-half/CMakeLists.txt`: installs `lib/<target>/waffle-continuation-fork.o`, which `wasiSysrootOutputs` in `tools/wasi-libc-install.ts` lists.
- `libc-top-half/musl/include/unistd.h`: declares `fork()` under `_WAFFLE_CONTINUATION_FORK` and rejects selecting it together with `_WAFFLE_FORK_PROFILE`.

Original Waffle addition: `libc-bottom-half/sources/waffle-continuation-fork.c` defines `fork()` over `runtime_proc.fork_reserve`, `runtime_proc.signal`'s critical-section deferral, the `wafflify.suspend` intrinsic on a zeroed, 16-byte-aligned 64 KiB static arena, and `runtime_proc.fork_resume`. Waffle does not serve `fork_reserve` or `fork_resume` yet, and no program links the object.

## FIFO creation in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.9` (`waffle` branch, fork pull requests 11 and 14, pinned by `packages/waffle/scripts/wasi-libc.json`) builds on `kernel-cwd` against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-top-half/musl/include/sys/stat.h`: declares `mkfifo`, `mkfifoat`, `mknod` and `mknodat` on Preview 1.
- `libc-bottom-half/sources/posix.c`: `mkfifo` resolves its path as the other path calls do, from the kernel working directory when the profile is active.
- `libc-bottom-half/sources/at_fdcwd.c`: `mkfifoat`, `mknod` and `mknodat`. `mknod` is `mknodat(AT_FDCWD, ...)` as in musl; `S_IFIFO` creates a FIFO; type 0 or `S_IFREG` creates an empty regular file through `openat(O_CREAT|O_EXCL)` and `close`, so an existing entry fails `EEXIST`, as Linux creates one without opening it; a directory, device or socket type fails `EPERM`, and bits naming no type fail `EINVAL`, before the host is reached.
- `libc-bottom-half/CMakeLists.txt`: builds `sources/waffle_mkfifo.c`.

Original Waffle code:

- `libc-bottom-half/sources/waffle_mkfifo.c`: `__waffle_nocwd_mkfifoat` calls the weak `__waffle_path_mkfifo_hook` with `mode & 07777`, or fails `ENOSYS` when no hook is linked.
- `libc-bottom-half/crt/waffle-command-cwd.c` and `headers/private/wasi/waffle_posix.h`: the hook over `runtime_fs.path_mkfifo`, so only a Waffle command link imports it.

The `fifo` case of `packages/waffle/tests/fixtures/posix-modes-guest.c`, `packages/waffle/tests/vfs-fifo-create.test.ts` and the kernel's FIFO creation (`MKFIFO_AT`, `createSpecialInodeInParent` in `vfs/engine-helpers.ts`) are original Waffle code.

## Empty pathnames in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.8` (`waffle` branch, fork pull request 13, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files: `libc-bottom-half/sources/chdir.c` (`__wasilibc_find_relpath_alloc`) and `libc-bottom-half/sources/preopens.c` (`__wasilibc_find_abspath`) fail an empty pathname with `ENOENT`. Upstream joined `""` to the working directory or turned it into a preopen's root, so `stat("")` and `open("")` named that directory, `mkdir("")` failed `EEXIST`, and `rmdir("")` removed the working directory.

## System information in shared libc

At wasi-libc revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, `libc-top-half/musl/src/conf/sysconf.c`
reports one CPU and `libc-top-half/musl/src/misc/uname.c` sets the release to `0.0.0`. Both now
call weak hooks so Waffle commands read the same values as [procfs](vfs.md#proc). The original
command profile in `libc-bottom-half/crt/waffle-command-cwd.c` defines those hooks over
`runtime_fs.nprocessors` and `runtime_fs.uname_release`. The profile and the two musl callers
share the declarations in `libc-bottom-half/headers/private/wasi/waffle_posix.h`.
A plain Preview 1 link keeps the upstream answers.

## Truncate and write intent in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.10` (`waffle` branch, fork pull requests 16 and 17, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream files:

- `libc-bottom-half/sources/truncate.c`: a negative length fails `EINVAL` before the path is looked up. Under the profile, `truncate` goes to the host by path and the host's answer is final; without the hook it opens the file for writing and calls `ftruncate`, as upstream does.
- `libc-bottom-half/sources/posix.c`: `__waffle_truncate` resolves the path as the other path calls do and calls the weak `__waffle_path_truncate_hook`.
- `libc-bottom-half/cloudlibc/src/libc/fcntl/openat.c`: an open with `O_WRONLY` or `O_RDWR` goes through the `path_open_mode` hook with `__WAFFLE_OFLAGS_WRITE` (32), and when the hook runs its errno is final, `ENOSYS` included. Only an open the hook is not linked for, or that needs nothing from it, uses plain Preview 1 `path_open`.

Original Waffle code:

- `libc-bottom-half/crt/waffle-command-cwd.c` and `headers/private/wasi/waffle_posix.h`: the truncate hook over `runtime_fs.path_truncate`, the `__WAFFLE_OFLAGS_WRITE` bit, and the rule that the open and truncate hooks' answers are final.

The host side is original Waffle code: `Wasi.truncatePath` in `packages/waffle/core/wasi.ts`, the write-intent refusal in `packages/waffle/core/wasi/paths.ts`, and `stockRuntimeFs` in `tools/program-wasi-command.ts`, which serves both through Node's Preview 1. The `fifo` and `open-slash` cases of `packages/waffle/tests/fixtures/posix-modes-guest.c` compare them with Linux.

## Device numbers in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.11` (`waffle` branch, fork pull request 18, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause; musl MIT).

Adapted upstream file:

- `libc-bottom-half/cloudlibc/src/libc/sys/stat/stat_impl.h`: `to_public_stat_ext` copies the record's `rdev` into `st_rdev` when `__WAFFLE_FILESTAT_EXT_RDEV` (16) is set, and leaves it 0 otherwise. GNU diffutils compares `st_rdev` to tell two character devices apart, so `cmp` no longer takes a terminal for `/dev/null`.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` and `libc-bottom-half/crt/waffle-command-cwd.c`: the 96-byte record with `rdev` at offset 88 and the `__WAFFLE_FILESTAT_EXT_RDEV` flag.

The host side is original Waffle code: the device numbers in `packages/waffle/core/filesystem.ts`, which devfs, the pseudoterminal endpoints and terminal stdio report, and the encoder in `packages/waffle/core/wasi/libc-profile.ts`. The `device-numbers` case of `packages/waffle/tests/fixtures/posix-modes-guest.c` compares them with Linux. This release's `ppoll.c` change, a pipe guess from the Preview 1 filetype, is gone since `waffle-v0.4.13`; see [Poll state in shared libc](#poll-state-in-shared-libc).

## Readdir types in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.12` (`waffle` branch, fork pull request 19, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause).

Adapted upstream file:

- `libc-bottom-half/cloudlibc/src/libc/dirent/readdir.c`: upstream copied the Preview 1 filetype into `d_type` and asserted that `DT_FIFO` equals `SOCKET_STREAM`, so a stream socket's entry read as a FIFO. The Preview 1 path now maps `SOCKET_DGRAM` and `SOCKET_STREAM` to `DT_SOCK`, and stats an entry whose type is unknown, as it already stat'd one with no inode number. Preview 1 has no FIFO filetype, so a FIFO's entry comes as unknown and takes `DT_FIFO` from the extended filestat. An entry with a known type is never stat'd. When the stat fails, an entry the host gave an inode number is still returned, as `DT_UNKNOWN`, with `errno` restored; upstream skipped it on `ENOENT` and left `ENOENT` set, or ended the listing on any other error. An entry with no inode number keeps upstream's skip on `ENOENT`, with `errno` restored. The `DT_` values are unchanged.

The host side is original Waffle code: `wasiFileTypeByte` in `packages/waffle/vfs/wasi/errno-map.ts` lists a FIFO as `UNKNOWN`, as its filestat already did, where it used `SOCKET_STREAM`. The `readdir-types` case of `packages/waffle/tests/fixtures/posix-modes-guest.c` checks a regular file, a FIFO and a bound Unix socket side by side through `readdir` and `lstat`, and prints the same lines natively on Linux.

## Vectored and positional writes

In `waffle-v0.4.14`, the Preview 1 paths under `libc-bottom-half/cloudlibc/src/libc` adapt
wasi-libc revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (cloudlibc BSD-2-Clause).
`sys/uio/writev.c` rejects counts above `IOV_MAX` before inspecting the vectors. If they contain
no bytes, it checks the descriptor type and write rights with `fd_fdstat_get`. This avoids
sending an empty message on a shut socket. For `ENOTCAPABLE`, `unistd/pwrite.c` and
`sys/uio/pwritev.c` check seek rights first so a pipe reports `ESPIPE` before a write access
error. The socket cases in `libc-socket-poll.c` compare the return value and signal count with Linux.

## Poll state in shared libc

`waffle-computer/wasi-libc` tag `waffle-v0.4.14` (`waffle` branch, fork pull requests 22 and 24, pinned by `packages/waffle/scripts/wasi-libc.json`) against [`WebAssembly/wasi-libc`](https://github.com/WebAssembly/wasi-libc/tree/2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13) at revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13` (Apache-2.0 with LLVM Exception / MIT; cloudlibc BSD-2-Clause).

Adapted upstream files:

- `libc-bottom-half/headers/public/__header_poll.h` documents the two link profiles. In the command profile, `libc-bottom-half/sources/ppoll.c` requests `FD_STATE` for an entry with no directional interest. Plain links keep the upstream behavior.
- `libc-bottom-half/sources/ppoll.c`: an fd event whose `eventrwflags` carry `__WAFFLE_EVENTRWFLAGS_REVENTS` holds the descriptor's poll state in Linux's bits shifted left by 8 (see [Poll state](host-abi.md#poll-state)). `poll` copies that state into `revents`, masked to the requested events plus `POLLERR`, `POLLHUP` and `POLLNVAL` as Linux masks it, and keeps `POLLOUT` beside `POLLHUP`. An unmarked event, a stock Preview 1 host's, keeps upstream's mapping, including its rule that `POLLHUP` clears `POLLWRNORM`. The v0.4.11 guess that read an unknown Preview 1 filetype as a pipe is deleted.
- `libc-bottom-half/cloudlibc/src/libc/sys/select/pselect.c`: a descriptor in the read set is ready on `POLLRDNORM`, `POLLHUP` or `POLLERR`, and one in the write set on `POLLWRNORM` or `POLLERR`, as `POLLIN_SET` and `POLLOUT_SET` in Linux's `fs/select.c` count them; upstream read only `POLLRDNORM` and `POLLWRNORM`. The command profile validates exception-only descriptors before removing them from the wait. When no descriptors or timeout remain, the wait stays interruptible through the profile’s pause hook. This applies on every host, so under a stock host an errored descriptor is now readable and writable.

Original Waffle code:

- `libc-bottom-half/headers/private/wasi/waffle_posix.h` declares the `__WAFFLE_EVENTRWFLAGS_*` bits and optional hooks. `libc-bottom-half/crt/waffle-command-cwd.c` supplies the poll and pause hooks together.

The host side is original Waffle code: `core/wasi/poll-state.ts` computes each event's state, `core/wasi/poll-locks.ts` marks every fd event, and `proc/tty/table.ts` sets a pseudoterminal end's state. The `poll-hangups` and `fifo-peers` cases of `packages/waffle/tests/fixtures/posix-modes-guest.c` and the pipe poll case of `packages/waffle/tests/fixtures/libc-process.c` compare the reported bits with Linux.

## Native Git line endings and work-tree cleanup

`packages/git/src/git-convert.ts`, `packages/git/src/git-wildmatch.ts` and `packages/git/src/git-worktree.ts` restate Git v2.56.0 (`a018953688f1b10bddf91bff8747068f5f4746a4`) behaviour in TypeScript. No Git source is copied.

- `commandFilesystem` gives each command a filesystem with a `waffleCommand` hook that the patched `FileSystem#read`, the work-tree walker and forced checkout use. It reads `core.autocrlf`, `core.safecrlf`, `core.eol`, `core.fileMode`, `core.symlinks` and `core.ignoreCase` once, when the command starts, as `git_default_core_config` does: every assignment in file order, so a bad value exits 128 even when a later line sets a good one. `core.autocrlf` is `input` or a boolean, `core.safecrlf` is `warn` or a boolean, `core.eol` is `lf`, `crlf` or `native`, and booleans go through `configBool`, which accepts `0`. A key written without `=` is true for the five booleans, as `git_config_bool` reads a missing value, and leaves `core.eol` unset.
- `toGit` is `convert_to_git` for line endings. The action comes from `convert_attrs`: the `text` attribute, else the legacy `crlf` attribute, then `eol`, then `core.autocrlf`. Text drops each CR before an LF. Auto leaves a file alone that `convert_is_binary` calls binary: a NUL, a lone CR, or more than one control byte per 128 printable ones (`gather_stats`), and, as `has_crlf_in_index`, a file whose index blob (stage 0, else stage 2) is text with CRLF. The bytes are never decoded, so a byte order mark or invalid UTF-8 stays.
- When the bytes are about to be written as an object (`add`, `stash push`), `check_global_conv_flags_eol` checks the round trip: with `core.safecrlf` true a conversion that would not round-trip exits 128 before the stash or index is written, and with `warn` it prints native's `in the working copy of '<path>'` warning. Reads that only compare content check nothing, as native passes no `CONV_EOL_` flags there. `add` stages only the paths whose work tree differs from the index, so a tracked file whose stats or content still match is never read for the check, as `ie_match_stat` skips it. It checks the changed tracked files before it stores them, and the new files after it lists the ignored operands and before it stores those, as `add_files_to_cache` and `add_files` run, which prints the warnings in native's order. `stagePaths` (see [isomorphic-git add staging](#isomorphic-git-add-staging)) writes the index once; its read of each file refuses again what `core.safecrlf` refuses, without a second warning, so bytes that changed after the check are never stored unchecked and a refusal leaves the index unchanged. `stash push` converts only the paths whose work tree or index differs from HEAD in content or mode, as `diff-index HEAD` selects them in `stash_working_tree`; a file both keep as HEAD has keeps its staged blob. The mode is native's `ce_mode_from_stat`: with `core.fileMode` false a regular file keeps the mode of the regular file its index entry records, else `100644`, so a chmod alone is no change and an edited file is stashed with its indexed mode.
- `has_crlf_in_index` reads the index the command's preflight (`src/git-names.ts`) read through upstream's parser, so a name keeps its exact bytes, a leading U+FEFF included. The hook gets paths as upstream joins them, so a work tree at `/` gives `//f`; repeated slashes are collapsed before the path below the work tree is taken.
- Attributes come from each `.gitattributes` from the work-tree root down to the file's directory and from `<gitdir>/info/attributes`, read the first time a path needs them, in `attr.c`'s precedence: `info/attributes`, then the deepest directory's file up to the top level's, and within a file the later line. As `fill` does, each attribute takes the first state found in that order, and a macro adds its states only when the attribute is first set to true, so a macro that names itself or another macro ends. A macro's definition comes from the highest-precedence `[attr]` line, at the top level or in `info/attributes`. Lines follow `parse_attr_line`: a BOM on the first line is skipped, a quoted pattern is C-unquoted, and a line with an invalid attribute name is dropped. A negative pattern or a line of 2048 bytes or more is dropped with native's warning. A `.gitattributes` in the work tree that is a symbolic link is not followed: native opens it with `O_NOFOLLOW` and warns `unable to access '<path>': Too many levels of symbolic links`, and so does Waffle. `info/attributes` is followed. Patterns follow `path_matches`: a pattern without a slash matches the file's name, any other the path below its file with `WM_PATHNAME`; a directory-only pattern never matches a file.
- `wildmatch` is `dowild` over bytes, so `?` and a bracket match one byte of a UTF-8 name, `**` follows native's star-run rules, a bracket takes `\` escapes and Git's ASCII character classes (an unknown class name, `toString` included, aborts the match), and a reversed range adds no matches: its first endpoint still matches as a literal, as in native `dowild`.
- `checkoutWorktree` runs upstream `checkout` and then removes the directories its deletions left empty, deepest first, as `schedule_dir_for_removal` and `remove_scheduled_dirs` do in `symlinks.c`. `stash push -u` removes the directories its untracked files leave empty the same way, as `clean -d` does (`builtin/clean.c` `remove_dirs`). A directory that cannot be removed stays without an error, and the command's working directory is never removed (`startup_info->original_cwd`).

Known gaps:

- The global attributes file (`core.attributesFile`, default `$XDG_CONFIG_HOME/git/attributes`) is not read, and a `.gitattributes` missing from the work tree is not read from the index.
- The `ident`, `filter` and `working-tree-encoding` attributes are not applied, and no conversion happens on checkout: `core.autocrlf true` and `eol=crlf` still write LF.
- `parse_attr_line`'s reports of an invalid attribute name or a macro outside the top level go to stderr in native and are not printed. `core.ignoreCase` does not fold attribute patterns.

Further upstream files the rules above follow: `builtin/add.c` (`add_files`), `builtin/stash.c` (`stash_working_tree`), `config.c` (`git_config_bool`), `environment.c` (`git_default_core_config`), and `read-cache.c` (`ie_match_stat` and `add_files_to_cache`).

## Native Git log layouts

`packages/git/src/git-log-format.ts` restates how Git v2.56.0 (`a018953688f1b10bddf91bff8747068f5f4746a4`) chooses and prints a `git log` layout, in TypeScript. No Git source is copied.

- Options follow `revision.c`: each `--pretty=` and `--format=` value goes through `get_commit_format` in argument order, so an invalid one exits 128 even before a valid one, and the last layout wins. A bare `--pretty` is the default layout and takes no value; a bare `--format` is not an option and exits 128 once the options and revisions have been read, as `cmd_log_init_finish` reports it after `setup_revisions`: a bad count or an unknown revision is reported first, and the operands after `--` are paths, which are not resolved. `--oneline` looks up `oneline` and sets `abbrev_commit` for the rest of the command, so a later `--pretty=medium` prints an abbreviated `commit` line. `log.abbrevCommit` is read first, through `configBool`; it abbreviates `oneline` and `medium`, never `%H`.
- Named formats follow `find_commit_format_recursive` and `git_pretty_formats_config`: native's built-in formats in `setup_commit_formats` order, then each `pretty.<name>`, a name a built-in has being ignored. A prefix matches ignoring ASCII case only (`istarts_with`), the name shortest in bytes wins and the earlier one wins a tie, aliases are followed at most as many times as there are formats, and a loop is reported as native reports it. A repeated name keeps its place; `is_alias` is never cleared, so a name first defined as an alias stays one and names its later value's text. A valueless `pretty.<name>` ends the command when a name is looked up, `--oneline` included.
- `format_commit_message` converts the message to UTF-8 whatever the output encoding, and finds the subject after `parse_commit_header`, which reads past a NUL inside a header line. Built-in `oneline` is `pretty_print_commit`: the message in the log output encoding, raw when that is empty, with `pp_header` ending the header after a one-byte line or at a NUL, so a NUL anywhere in the header leaves the subject empty. Both then take `skip_blank_lines` and `format_subject` with `get_one_line`, which stops at a NUL.
- `repo_logmsg_reencode`: the `encoding` header is read from the buffer as a C string; UTF-8 needs no conversion and glibc's names for ISO-8859-1 convert byte for byte. A message with an `encoding` header ends at its first NUL even in the output's encoding, as native copies it as a C string to rewrite the header; without one it is used whole.
- The config is read as `git_log_config` reads it before any option, in one pass in file order: `core.abbrev` (through `src/git-abbrev.ts`), `log.abbrevCommit`, and `i18n.logOutputEncoding` and `i18n.commitEncoding`, which `git_config_string` refuses without a value. The first bad assignment exits 128 even when a later one is valid or nothing abbreviates.

Local changes: Waffle writes UTF-8 only, so another output encoding exits 129 before anything is printed, and a commit encoding other than UTF-8 or ISO-8859-1 exits 128 when the message must be converted, where native converts it with iconv. Layouts other than `medium`, `oneline` and user formats of `%H`, `%h`, `%s`, `%n` and `%%` exit 129.

Further upstream files the rules above follow: `builtin/log.c` (`cmd_log_init_finish` and `git_log_config`), `config.c` (`git_config_string`), and `strbuf.c` (`istarts_with`).

## Native Git ref lookup

`packages/git/src/git-refs.ts` restates these Git v2.56.0 (`a018953688f1b10bddf91bff8747068f5f4746a4`) lookup rules in TypeScript. No Git source is copied. It reads refs through isomorphic-git and the filesystem, so the ref file parsing listed under known gaps below is upstream's, not native's:

- Ref contents as `parse_loose_ref_contents` reads them (`refs/files-backend.c`): trailing ASCII whitespace is stripped, a symbolic target after `ref:` ends at a NUL, and an object ID in either case may be followed by a NUL or whitespace, as `FETCH_HEAD`'s metadata is. One lookup reads at most five refs, the final direct ref included (`SYMREF_MAXDEPTH` in `refs_resolve_ref_unsafe`).
- The six lookup rules of `ref_rev_parse_rules` in `refs.c:620-628`, tried in order: `<name>`, `refs/<name>`, `refs/tags/<name>`, `refs/heads/<name>`, `refs/remotes/<name>` and `refs/remotes/<name>/HEAD`. A rule counts only when its ref resolves to an object, as in `dwim_ref`.
- `get_oid` order: a full object ID, then the first matching ref, then a unique object ID prefix. When `~<n>` or `^<n>` steps follow, an ambiguous prefix is narrowed to the candidate objects that peel to a commit, as `GET_OID_COMMITTISH` does with `disambiguate_committish_only` in `object-name.c:146`. Candidates are counted before peeling, so an annotated tag and the commit it names are two. A commit listed in `.git/shallow` has no parents, as `register_shallow` grafts it in `shallow.c:32`.
- `checkout`'s remote guess follows `unique_tracking_name`: it honours `checkout.guess`, and each remote contributes the first fetch refspec that maps the branch. When several remotes have the branch, `checkout.defaultRemote` picks one of them, as `check_tracking_name` records `default_dst_ref` (`checkout.c`); a name it does not match still fails with exit 128. The setting is read first, as a string, so a key with no value exits 128 even when only one remote has the branch. `checkout` and `switch` read `checkout.guess` first, through `configBool` in `packages/git/src/git-context.ts`, which restates `git_config_bool` (`parse.c:175` and `parse.c:192`): `true`, `yes`, `on`, `false`, `no`, `off` and the empty string in any case, else an `int` with an optional `k`, `m` or `g` unit that is true unless zero. Any other value exits 128, as `builtin/checkout.c:1294` dies.
- Fetch refspecs map an upstream as `refspec_find_match` does (`refspec.c`): negative refspecs (`^<src>`) are checked first through `refspec_find_negative_match`, which maps the queried source back through each positive refspec. For a pattern it matches the pattern's destination against the source name, so native excludes an exact mapping but not a wildcard one, and Waffle keeps that. `match_refname_with_pattern` splices the part one `*` matched. A lone `@` source is `HEAD`, and a refspec `parse_refspec` refuses ends `branch -d` with exit 128 before it deletes anything, as native `read_config` parses every remote's fetch refspecs first. `branch -d` and `rev-parse --short` abbreviate through `src/git-abbrev.ts`: `core.abbrev` is read as `git_default_core_config` reads it (`environment.c`: `auto`, a false value for full IDs, else `git_config_int` with `0x`/octal and k/m/g units, at least 4, full IDs from 40), the automatic length comes from the packed object count as `odb_find_abbrev_len` computes it (`odb.c`), and the shortest unique prefix compares neighbours among the objects under the ID's first byte, loose and packed, as `find_abbrev_len_packed` does. `branch -d` refuses with exit 129 while `info/grafts` (or `GIT_GRAFT_FILE`) exists, because Waffle's ancestry walk does not read grafts; `-D` is unaffected. `branch -d` gives `advice.forceDeleteBranch` hints as `advise_if_enabled` does (`advice.c`), off when `GIT_ADVICE` is false.

- `branch <name> [<start>]` resolves its start point with the same lookup and writes the commit it resolved, as `create_branch` does: a start point that names nothing exits 128 instead of creating no branch with exit 0. `branch -d` and `-D` of a branch that does not exist exit 1, as native does. They read the branch itself without following it, as native's `RESOLVE_REF_NO_RECURSE` does, so a symbolic branch is deleted, without a merge check, even when its target is missing. `deleteRef` deletes the ref as `files_transaction_prepare` and `files_transaction_finish` do (`refs/files-backend.c`): it takes `<ref>.lock`, reads the loose ref under it, takes `packed-refs.lock`, and, only when the file holds the ref (`is_packed_transaction_needed`), writes the new `packed-refs` in full to `packed-refs.new` (`packed_transaction_prepare`). Only then does it remove the reflog, as `files_transaction_finish` does, rename `packed-refs.new` over `packed-refs`, remove the loose ref, and remove the parent directories the delete emptied below `refs/<kind>/` (`try_remove_empty_parents`). So a staging file that cannot be created or written fails the delete with exit 1 and keeps the reflog. A missing reflog counts as removed, as `unlink_or_warn` treats `ENOENT`, so its emptied directories still go; one that cannot be removed only warns. Each deleted name removes one packed record, so of two identical records one stays, as native's merge of sorted records with sorted deletions leaves it. A directory in the loose ref's place is left, as native reads the packed ref instead. A loose ref stored as a symbolic link follows `files_read_raw_ref`: a link whose target is a ref name under `refs/` is a symbolic ref to that name, any other link is read through, and a link that cannot be read is a broken ref that hides the packed record, so `rev-parse` fails and `-d`/`-D` exit 1 with the record kept. A lock or write that fails exits 1 with every ref kept; a `packed-refs` file native cannot read exits 128. The locks and `packed-refs.new` join the files the CLI removes on a signal from the turn their exclusive create returns, never before, so a signal never removes another command's file of the same name; a signal between the create and that turn leaves the file behind, as it can in native.

Local changes: a name that abbreviates several refs is refused by `rev-parse` instead of warned about. `packed-refs` is read with the patched upstream functions `readPackedRefs` and `checkRefnameFormat` (next section), which the core entry exports with `GitConfigManager`, so Waffle's lookups, its raw-name preflight, its branch delete and upstream's resolver and listing share one reader. Waffle imports them from the core entry, which bundles them anyway, so the `managers` entry's copies drop out of the bundle.

Known gap: upstream's own lookups, such as the HEAD it reads during `checkout`, follow symbolic refs without native's five-read limit; they stop only at a cycle.

Further upstream files the rules above follow: `branch.c` (`create_branch`), `config.c` (`git_config_bool` and `git_config_int`), `refs/packed-backend.c` (`is_packed_transaction_needed` and `packed_transaction_prepare`), `remote.c` (`read_config`), and `wrapper.c` (`unlink_or_warn`).

## Native Git merge state

`packages/git/src/git-merge.ts`, `packages/git/src/git-history.ts` and `packages/git/src/git-stash.ts` restate how Git v2.56.0 (`a018953688f1b10bddf91bff8747068f5f4746a4`) starts, records and ends a merge, a cherry-pick and a revert. No Git source is copied; the messages are native's, byte for byte.

- `remove_merge_branch_state` removes `MERGE_HEAD`, `MERGE_RR`, `MERGE_MSG` and `MERGE_MODE`, deletes `AUTO_MERGE` as a ref under `AUTO_MERGE.lock`, which only reports a lock another command holds or a non-empty directory in its place, then saves a `MERGE_AUTOSTASH` to the stash list with the message `autostash`. Every merge that succeeds runs it, as do `merge --quit`, and checkout and `switch` through `remove_branch_state`, which first ends a cherry-pick or revert and removes `SQUASH_MSG`, and so does `stash push`'s `reset --hard`. A stash that cannot be stored prints `error: cannot store <oid>` and the command goes on, as in `apply_save_autostash_oid`; native has already deleted `MERGE_AUTOSTASH` then, and Waffle keeps it. Once the stash is applied or saved, `MERGE_AUTOSTASH` is deleted under its lock only while it still names that stash. When another command holds `MERGE_AUTOSTASH.lock`, each delete prints native's `cannot lock ref` error and `MERGE_AUTOSTASH` stays; `merge --abort` then both saves the stash, in its reset's `remove_branch_state`, and applies it, and exits 0, as native does.
- `sequencer_post_commit_cleanup` removes a `CHERRY_PICK_HEAD` or `REVERT_HEAD` that resolves, warning about it when checkout or `switch` cancels it, and `AUTO_MERGE`. Each is deleted as a ref under its lock: one another command has locked is reported and stays, with no warning, and the commit or checkout succeeds. When one was there and `.git/sequencer/todo` is down to one line (`have_finished_the_last_pick`), the pick or revert just concluded was the last, so `.git/sequencer` is removed. `commit` runs it, then removes `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` and `SQUASH_MSG`, but not `MERGE_RR`, as `builtin/commit.c` does, and applies the autostash.
- `merge --abort` takes `MERGE_AUTOSTASH` aside, runs `reset --merge`, which records `ORIG_HEAD` and runs `remove_branch_state`, then applies the autostash with `stash apply`'s code. As in `apply_save_autostash_oid`, a stash that applies prints `Applied autostash.`, and one that does not is saved to the stash list. Like `reset`'s `update_refs_for_reset`, an `ORIG_HEAD` another command has locked is reported and the abort completes; `stash push` treats it the same way.
- Every ref lock removes a tree of empty directories in the ref's place and refuses any other directory with native's `there is a non-empty directory` error, as `lock_raw_ref` does once it holds the lock, so a merge that is not a fast-forward fails with exit 2 before it commits. A merge that stops on a conflict writes `MERGE_HEAD`, `MERGE_MODE` (`no-ff` or empty), `MERGE_MSG` with a `Conflicts:` list of the unmerged paths commented with whichever of `core.commentChar` and `core.commentString` the config sets last, as `git_default_core_config` reads both into one setting (`write_merge_state`, `append_conflicts_hint`), and `AUTO_MERGE`, the tree of the result with its conflict markers, which the patched upstream merge returns (next section). merge-ort writes `AUTO_MERGE` for every merge that is not a fast-forward, and a lock it cannot take fails the strategy with exit 2 and `Merge with strategy ort failed.`. Waffle takes that lock before the merge writes anything, so the index and work tree stay as they were; native resets them, but leaves a file the failed merge added behind, untracked. Every merge that gets past its checks records `ORIG_HEAD`, a fast-forward and an up-to-date merge included. Native writes it as soon as it has the merge bases, even before refusing local changes; Waffle writes it after its own checks, so a merge it refuses changes nothing.
- `switch` dies while a merge, cherry-pick or revert is in progress (`die_if_some_operation_in_progress`), as `wt_status_get_state` sees them: `MERGE_HEAD` passes `stat`, a `CHERRY_PICK_HEAD` or `REVERT_HEAD` resolves, or the todo list starts with `pick` (or `p`) or `revert` (`sequencer_get_last_command`). Checkout does not check.
- `commit`, `merge`, checkout and `stash` refuse unmerged entries in native's words: `commit` lists `U<TAB><path>` on stdout and `merge` and `commit` print `error_resolve_conflict`'s message and hint, which `advice.resolveConflict` turns off. `merge` reads that setting before its options, so a value that is not a boolean stops `merge --quit` and `merge --abort` too. `--ff-only` over diverged branches prints `advice.diverging`'s hint.
- `commit` that concludes a cherry-pick, with `CHERRY_PICK_HEAD` and no `MERGE_HEAD`, keeps the picked commit's author name, email and date over `GIT_AUTHOR_*`, as `determine_author_info` reads it from `CHERRY_PICK_HEAD`.
- `stash apply` writes only the paths whose work-tree file the stash changes, by mode as well as blob, through the same checkout as every other path write, and stages each path the stash changes as `unstage_changes_unless_new` leaves it: as the index had it before the apply, or added when the stash added it; with `--index`, as the stash's index had it. Where the index changed only a path's mode since the stash's base, as a staged `chmod +x` does, merge-ort merges the mode and the content apart, so the path gets the stash's content with the index's mode and the mode stays staged. The checkout writes the merged tree that `AUTO_MERGE` records, so such a file is unlinked and created once with that mode. Where the stash made that mode change itself, the checkout writes it once, and where the index also holds the stash's content, the path is left alone, as native's merge leaves a path the index already holds as merged, unstaged edits included. A path whose mode both sides changed differently, or that the stash deletes, needs a real merge, which Waffle refuses before writing. Staged and unstaged work elsewhere stays. Before it writes, it refuses local work native's merge would overwrite (`verify_uptodate` and `verify_absent` in `unpack-trees.c`) with native's messages and exit 128: a tracked file whose content or mode differs from the index, or that a directory has replaced, whatever it holds and whatever `core.fileMode` says (where the stash deletes that file, native's `verify_absent_if_directory` comes first, so a directory holding untracked files or a Git repository refuses with `would lose untracked files`, and the one the command runs in with `Refusing to remove the current working directory`, unless an exclude pattern matches the directory's name), and an untracked file that is not ignored, or a directory holding one or a Git repository at any depth, as `verify_clean_subdirectory` reads it; a missing file is written again, and an ignored file or link at the path is replaced. Native decides on what `lstat` finds at each path it writes, so on a filesystem that folds names, such as a case-insensitive one or an ext4 directory with `+F`, an entry stored under another name, in the last name or a directory above it (`N` at `n`, `D/n` at `d/n`, `Ä` at `ä`), is local work whatever `core.ignoreCase` says. When status lists nothing under a written path's exact name, Waffle reads it with `lstat` too. An untracked file found there refuses the apply as untracked work, as `check_ok_to_remove` does, unless an exclude pattern matches the written name, or, with `core.ignoreCase`, the file is that of an index entry named but for ASCII case (`icase_exists`) and still holds it. Native compares the file with the first such entry its name hash yields; Waffle requires it to hold every entry `lstat` finds as the same file. A tracked path's file found under another name refuses the apply with native's `Your local changes` error unless it still holds the index entry, as native's refresh and `ie_modified` decide: a different mode, or a size other than the one the entry's stat data records (unless that is 0), is a change whatever the converted content, and only then are the converted bytes compared. A file that holds the entry is removed before the checkout writes the path, as `checkout_entry` unlinks it, so the file takes the stash's name. A directory found there is checked under the name it is stored by. A filesystem that keeps the names apart finds nothing, and the path is written beside the other name. Native's merge also replaces a directory with everything in it; Waffle removes only a tree of empty directories, one `rmdir` at a time, which fails on anything else, and refuses a directory holding an ignored file, a link or the command's working directory with its own error and exit 128. That refusal comes before the apply changes anything, the `--index` reset, `ORIG_HEAD` and the untracked restore included, so the work tree, index, refs and stash list stay as they were. Native keeps a directory where it writes a gitlink, with what it holds; Waffle removes it only when it is a tree of empty directories and refuses otherwise. Every leading directory of a path the stash writes is read with `lstat` first, so nothing is written or removed through a link: a link or file there that status lists as untracked refuses the apply with native's `untracked working tree files would be overwritten` error naming it, as `has_symlink_leading_path` leads native's checkout to remove it, and an ignored one is refused with Waffle's error, where native removes it. The index's gitlinks, which upstream's status does not list, count as staged entries in the file/directory checks below, and so does a staged deletion of a gitlink at a path the stash changes, read from the stash's base, so a stash that moves a submodule whose deletion is staged is refused as a real merge. A deletion the stash made too stays staged, as native's merge leaves it. The directory the command runs in is never replaced, also when the work tree is `/`: that refusal is native's `Refusing to remove the current working directory`. Native restores the stash's untracked files even then, and so does Waffle. The restore is native's `checkout-index --all`, which writes in the index's byte order and never through a link: a file whose path already holds something, a dangling link or a directory included, is left with `<path> already exists, no checkout` and the rest are restored, and at the first file whose leading directory is a link or a file it stops with `cannot create directory at '<dir>': File exists`. Either ends with `could not restore untracked files from stash`, the apply exits 128, and `pop` keeps the entry. Waffle restores in the same order and stops the same way, checking each leading directory once. It creates the missing leading directories itself, as `create_directories` does, through upstream's `mkdir`, which retries a transient ENOENT, so one it cannot create stops the restore with native's `cannot create directory at '<dir>'` and the error. A path below a directory that may not be searched counts as missing, as native's check finds it, so creating it reports `Permission denied`. Each file is created exclusively (`wx`), as `checkout-index` opens it, so a file that check could not see is never overwritten: the write fails with `unable to create file <path>: File exists`. A work-tree error other than a missing path, such as EIO from `lstat`, stops the restore with `unable to stat '<path>'` or `unable to create file <path>`, after the messages already collected (the merge's refusal and any `already exists` lines) and before `could not restore untracked files from stash`. Each restored file keeps its mode: an executable file stays executable and a link is a link, or with `core.symlinks` false a regular file holding the link's target, as native's checkout writes it. A path the stash changes that is staged differently would need a real merge, which Waffle refuses with exit 1 before writing anything, as it refuses an index entry inside a directory where the stash writes a file, or a file where it writes inside a directory; native's merge records a file/directory conflict there and exits 1. With `--index`, native's `apply --cached` refuses that file or directory first, with its own errors and exit 128, and so does Waffle. With `--index` and a stash whose index differs both from its base and from the current index, it first runs native's `git reset`: the index goes back to HEAD, `ORIG_HEAD` records HEAD and `remove_branch_state` ends a merge, cherry-pick or revert, so the merge's `MERGE_HEAD`, `MERGE_MSG` and `MERGE_MODE` go. A path that was staged then refuses the apply as `merge_start` does. Staged paths are found by comparing HEAD's tree with the index, by mode as well as object, so a staged `chmod +x` is one; no tree object is written for it. Before the reset, native's `apply --cached` checks each path the stash's index changes against the index entry, and so does Waffle: one it changes or deletes must be in the index (`does not exist in index`) with its base's type, so a gitlink or symbolic link staged there is `wrong type`, and one it adds must not be (`already exists in index`). Any of these fails the apply with exit 128 and the index unchanged. A mode that differs within the type is warned of as `<path> has type <mode>, expected <mode>`. The apply records `AUTO_MERGE`, the index it started from with the stash's work tree at the paths it writes, before it writes the index, as native's merge does. A stash whose work-tree tree is its base's, compared by ID as native's `oideq` does, such as one of untracked files only, stops where native's `merge_ort_nonrecursive` stops: it prints `Already up to date.`, records no `AUTO_MERGE` and writes no tracked path, so a lock on `AUTO_MERGE` does not fail it. When the ref cannot be updated, because another command holds its lock or a non-empty directory is in its place, native's index is rolled back and the merged work tree stays: Waffle writes the work tree with the same checkout, puts every index entry back, restores the untracked files and exits 128 with native's `update_ref failed` error. When `stash pop` cannot apply, it prints `The stash entry is kept in case you need it again.` on stdout, as `do_pop` does.
- `stash push`, `drop`, `clear` and the drop in `pop` take `refs/stash.lock`, as native's ref transactions and `reflog_delete` do, and choose the entry under it; `pop` drops only the entry it applied. A save writes the ref's new value to `refs/stash.lock` before it touches the reflog, as native prepares a ref transaction, so a failed write publishes neither. It replaces a tree of empty directories in the ref's place, as `lock_raw_ref` does, and writes the reflog in full to `logs/refs/stash.lock` and renames it into place, so a failed write leaves the reflog whole. A drop chooses its entry and rewrites the ref and reflog under one hold of the lock, as `reflog_delete` does with `EXPIRE_REFLOGS_REWRITE`, chaining each line's old value to the line before; dropping the last entry deletes both while it still holds the lock, so a stash another command saves right after is kept. A held lock prints native's `cannot lock ref` and `Could not drop stash entry` errors for `drop` and `pop`, and `Cannot save the current status` for `push`; `clear` reports it in the words of Waffle's ref delete.

Known gaps: `commit` cannot apply an autostash, because the merge commit is not the commit the stash was made from; it prints `error: could not apply autostash; your changes are safe in the stash` and saves the stash to the stash list, where native applies it. A merge that stops on a conflict reports it in Waffle's words. `ORIG_HEAD` that is a symbolic ref (`git symbolic-ref ORIG_HEAD refs/heads/saved`) stays symbolic, and `merge`, `merge --abort` and `stash push` update the branch it names under both locks, as native's `refs_update_ref` does; native also appends to that branch's reflog, which Waffle does not write yet. Only `merge` reads `core.commentString` and `core.commentChar`, so only `merge` refuses an empty value, with native's `bad config variable` error and exit 128 before it changes anything; native refuses it in every command.

Further upstream files the rules above follow: `builtin/stash.c` (`unstage_changes_unless_new`), `entry.c` (`create_directories`), `environment.c` (`git_default_core_config`), `merge-ort.c` (`merge_start`), `merge-ort-wrappers.c` (`merge_ort_nonrecursive`), `read-cache.c` (`ie_modified`), `reflog.c` (`reflog_delete`), `refs.c` (`refs_update_ref`), `refs/files-backend.c` (`lock_raw_ref`), and `symlinks.c` (`has_symlink_leading_path`).

## isomorphic-git add staging

`packages/git/src/git-index.ts` `stagePaths` replaces upstream `add` for the `add` command. Its `readBlob` and the blob write in `storeBlobs` carry over `addToIndex` from isomorphic-git 1.44.5 (`src/commands/add.js`, `dea0848b332e60945e3b588adbb368fe7daca110`, MIT): a symbolic link's blob is its `readlink` target, a file's is read through `FileSystem#read` with `core.autocrlf` and `waffleWrite: 'checked'`, a read that returns nothing is `NotFoundError`, the blob goes through `writeBlob`, and the index entry takes the `lstat` stats.

Original Waffle code, no upstream source:

- The scheduler: files are read concurrently, at most 16 and about 4 MiB between the start of a read and its blob write, and blobs are written one at a time in staging order: changed tracked files first, as native `add_files_to_cache` stores them, then new files, as `add_files` adds them (`read-cache.c` and `builtin/add.c`, Git v2.56.0). Each phase goes in full-path byte order, and the list of ignored operands is printed between them, so a tracked file that cannot be read ends the command before the list, as in native. A failure stops new work, no blob of a later path is written, and the work already started settles before the lock is released. One command writes each object once: a later file with the same content finds it written.
- One index write for every addition and removal, which deletes only the exact entries of removed paths.

Further upstream files the rules above follow: `object-file.c` (`index_path`).

## Native Git nested repositories

`packages/git/src/git-nested.ts` restates these Git v2.56.0 (`a018953688f1b10bddf91bff8747068f5f4746a4`) rules in TypeScript. No Git source is copied.

- `nestedRepository` is `is_nonbare_repository_dir` (`setup.c`), which tries `read_gitfile_gently` and then `is_git_directory`, plus `treat_directory`'s check that the `.git` is not the work tree's own gitdir by real path (`dir.c`). `.git` is read through links, as native's `stat` and `open` follow them. It counts when it is a directory that `is_git_directory` accepts: a `HEAD` that `validate_headref` accepts, then `objects` and `refs` in the directory `commondir` names, each passing `access(X_OK)`. It also counts when it is a regular file of at most 1 MiB starting `gitdir: ` whose path, without its trailing line ends, names such a directory relative to the work-tree directory, or a regular file that cannot be opened or read. Paths are joined as strings, so `..` is resolved after links, as native's system calls resolve it.
- `nestedHead` is `repo_resolve_gitlink_ref(path, "HEAD")`: `HEAD` in the nested gitdir, and a symbolic one followed through each target, which must be a well-formed ref name once the whitespace around it is gone, for at most five reads from `HEAD` (`refs_resolve_ref_unsafe`). Each target is read where native's files backend keeps it (`files_ref_path`): a worktree's own refs (`refs/worktree/`, `refs/bisect/`, `refs/rewritten/` and root refs such as `ORIG_HEAD`) in its gitdir, another worktree's under `worktrees/<name>/` and the main worktree's under `main-worktree/` in theirs, and every other ref in the common directory. Each read is `readLooseRef`, native `files_read_raw_ref`, the reader every other Waffle ref lookup uses: a link to a ref name under `refs/`, as `core.preferSymlinkRefs` writes `HEAD`, is a symbolic ref to that name, and a loose ref that cannot be read, a dangling link among them, resolves to nothing. Only a target with no loose file, or a directory there, is looked up in the common directory's `packed-refs`. A loose value is an object ID followed by nothing, a NUL, which ends the string native reads, or Git's `isspace` (space, tab, LF or CR) (`parse_loose_ref_contents`), and the null object ID counts as none.

Original TypeScript in the commands follows native in turn:

- `src/git-index.ts` `gitlink` is native `index_path` for a directory (`object-file.c`) with `fill_stat_cache_info`: mode `160000`, the directory's stats, and the nested `HEAD`'s commit. `stagePaths` removes paths before it inserts, so a gitlink replaces, in the same index write, the file the repository took the place of.
- `src/git-command.ts` `add` stages the row `sub/` as that gitlink, then prints `adding embedded git repository` and `advice.addEmbeddedRepo`'s hint once per command (`add_files`, `check_embedded_repo` and `embedded_advice` in `builtin/add.c`), among the new files' `core.safecrlf` warnings in byte order. A nested repository without a commit stops the command with native's `does not have a commit checked out`, `unable to index file` and `adding files failed`, exit 128, before the index is written. A pathspec that leads into the repository, such as `sub/t`, outranks `sub` or `.`, so the row is skipped unless an operand names it as `sub/` or `sub/.` (`do_match_pathspec`'s `MATCHED_RECURSIVELY_LEADING_PATHSPEC` in `dir.c`), and an existing path inside it matches nothing without an error. A file HEAD has under a staged gitlink or a repository the walk lists, such as `sub/t` after `git rm` once `sub` is a gitlink, is not added, since native's untracked walk enters neither and `add_files_to_cache` reads only index entries; upstream's walk lists HEAD's files there, and adding one replaced the gitlink. `status` ranks its operands the same way, and lists its rows in byte order of their full names, `sub/` with its slash, so `sub.z` comes first, as native sorts them.
- `src/git-stash.ts` `push -u` prints `Ignoring path sub/` where `sub/` falls in byte order among the untracked files it saves, as native `update-index` does with the untracked paths in order, so an earlier file's conversion refusal stops the push without the line and its warning comes first. It neither saves nor deletes the repository, and still counts it as an untracked change, so a stash with nothing else gets an empty untracked commit. `push` refuses a work-tree path that would be both a file and a directory in the work-tree commit's tree, such as HEAD's `sub/t` beside a staged gitlink `sub`, with native's `appears as both a file and as a directory` lines, exit 128 for `git stash push` and 1 for bare `git stash`, as `add_index_entry_with_check` (`read-cache.c`) refuses it in native's `update-index` on a temporary index. The push checks this while it builds the tree, before it changes a ref, the index or the work tree; the `stash push` tree-building item below gives the order of conversions and refusals.
- `src/git-context.ts` `porcelain` leaves `sub/` out of the untracked list when the index has a file `sub` (`index_name_is_other` in `dir.c`), and shows that file as changed in type, `T`, as `wt-status.c` does. A path with no index entry has no work-tree change, since native compares the work tree with index entries only, so HEAD's file inside a nested repository shows as `D ` whatever the file holds.

## isomorphic-git source patch

`packages/git/scripts/patch-git-source.ts` patches the npm package `isomorphic-git` 1.44.5 (upstream revision `dea0848b332e60945e3b588adbb368fe7daca110`, MIT) before `waffle-git` bundles or runs it. It only reads the installed package, because Bun's global store shares one copy of each package between every checkout on the machine. It refuses any file whose SHA-256 differs from the pristine digests recorded in `packages/git/third-party/git/provenance.json`, including the unpatched `package.json` and `models/index.cjs` it copies. An install that an earlier Waffle build patched in place is refused with the command that reinstalls it from a new Bun cache, since that build may also have changed the shared store. So is an install whose entry file links outside its own directory, which a registry install never produces. The script writes the patched package into a new temporary directory, completion marker last. Holding a build lock, an exclusive SQLite transaction on `.build/isomorphic-git.lock` whose OS file lock is released when its holder exits, even when it is killed, it renames that directory to `packages/git/.build/patched/<digest>`, named by the digest of its contents, unless a complete copy with that digest is already there, and repoints the `.build/isomorphic-git` link to its `node_modules/isomorphic-git` with one rename. A copy is complete only when its entries, their kinds, file contents and link targets match exactly, marker included. When an incomplete directory holds the digest's name, the new copy goes to `<digest>.<random>` beside it instead. The build then checks that the link names the complete copy. A build never deletes or replaces a published directory, so a reader keeps whichever copy it resolved; `bun run --cwd packages/git clean:patched` removes every copy but the current one and must run when no build or reader is active. Each copied entry resolves its dependencies where the installed entry does, from its real directory, nested `node_modules` first: the copy's `node_modules` links the package root's, an entry directory that resolves one elsewhere, such as `managers/node_modules`, gets its own link, and `buffer`, which the patch imports, links to the one the Git package declares. Only the dependencies the copied entries import get links, so the build needs no install of `minimisted`, `readable-stream` or `simple-get`, which only the CLI and HTTP entries use. The copied entries import `packages/git/src/git-ref-clean.ts` and `packages/git/src/git-crc32.ts` in place of `clean-git-ref` and `crc-32`, both Apache-2.0, and `join` from `packages/git/src/git-path.ts` in place of the `path.join` every entry file copies from ZenFS under LGPL-3.0-or-later. Neither licence can be combined with GPL-2.0-only. The copied block is replaced only when its SHA-256 matches. The corresponding-source archive holds the unmodified entry files, so it carries the texts of LGPL-3.0 and of GPL-3.0, which LGPL-3.0 builds on, from `packages/git/source-licenses/`; `packages/git/source-licenses.json` lists them with the SHA-256 of the gnu.org files. The ZenFS `join` read a backslash as a separator and kept Windows drive letters; the POSIX `join` gives what `path.posix.join` gives, so a backslash stays a filename character, as it is for native Git on Linux. The Git sources import `#isomorphic-git`; `imports` in `packages/git/package.json` maps that name to the link for bundlers, Node and Bun, and to the installed package for TypeScript types. Source builds need Linux or macOS; the script refuses Windows. The patched files are `index.js`, `index.cjs`, `managers/index.js`, `managers/index.cjs`, `models/index.js` and `models/index.cjs`; the `FileSystem` hunks that apply to `models/index.js` apply to `models/index.cjs` too. The `changes` list in that provenance file names every hunk:

- `compareStats` compares nanosecond timestamps. Racily clean entries follow native Git's rule (`is_racy_timestamp` in `read-cache.c`): `GitIndexManager.acquire` records the stats of the index file it read, and the worktree walker and `status` rehash an entry whose recorded mtime is not older than that file's. An earlier Waffle hunk instead treated any file modified in the last wall-clock second as changed. That included `.git/index` itself, so for a second after every index write each acquire re-read and parsed the whole index, once per file a walk hashed.
- Before `GitIndexManager.acquire` writes a newer index, every entry that was racy against the index it read and has not been hashed clean since gets size 0, as native `ce_smudge_racily_clean_entry` does. Without it, writing the newer index ended the racy window of an entry whose file had changed in the same tick, so the next command trusted its stats and reported the edit clean. Only the stat refresh's own inserts count as hashed clean, and only for the write that follows them.
- An entry recorded with size 0 whose blob is not the empty blob is smudged, and the worktree walker and `status` hash it instead of trusting its stats, as native `ce_match_stat_basic` and `ie_modified` do (Git v2.56.0, `read-cache.c:344-348` and `read-cache.c:474-491`). Without that check, a file truncated to nothing in the tick it was written matched its smudged entry: `status` reported it clean, and `checkout` overwrote it.
- `stash push` writes its index, work-tree and untracked trees from the index entries and new blobs, as native Git builds them in a temporary index file (`GIT_INDEX_FILE`), so it never writes `.git/index` before the forced reset to HEAD. Every entry keeps its racy window, and every index write goes through `GitIndexManager.acquire`. Native's temporary index refuses a changed path that is a file where the index holds a directory, or the other way around (`add_index_entry_with_check` in `read-cache.c`), such as HEAD's `sub/t` in the work tree beside a staged gitlink `sub`, and the push stops there with its `appears as both a file and as a directory` lines, exit 128 for `git stash push` and 1 for bare `git stash`. Native converts the file first, so `core.safecrlf` true refuses the conversion instead, with `Cannot save the current worktree state` after its `fatal` line, and `warn` prints its warning before the clash. With `-u`, native saves the untracked files before the tracked ones, so their conversion refuses, with `Cannot save the untracked files`, or warns first, and it adds tracked paths in index order, so `sub.a` comes before `sub/t`. Waffle saves the untracked files first, then converts the tracked paths in byte order and makes the same check while it builds the work-tree tree. Like native, it has written the index commit, and with `-u` the untracked commit, by then, which nothing reaches, but it stops before it changes a ref, the index or the work tree. Upstream's tree writer took both entries, so the push saved a tree `fsck` refuses (`duplicateEntries`) and then failed its reset with `Unhandled type commit-tree`.
- The worktree walker's stat refresh skips unmerged entries, as native `refresh_index` does. Inserting one replaced its conflict stages with a resolved stage-0 entry, so a conflicted file holding one stage's content showed as staged rather than `UU`. The index re-reads above used to hide this, because the refresh only writes entries that are still the objects it looked at.
- The ESM builds import the browser `Buffer` module locally instead of relying on a global.
- The `GitConfig` reader (upstream `src/models/GitConfig.js`) drops the file's final newline before it splits lines, and `GitConfig#toString` ends every line with LF. Upstream split the final newline into an empty last line that belonged to the last section, so deleting that section, as `branch -D` does, dropped the file's final newline, and a new section, as a guessed checkout writes, went after a blank line and was left without one. Native Git (`config.c`, v2.56.0) ends each line it writes with LF and removes a section through its last line, comments and blank lines included. It rewrites only the lines it changes, so an unchanged last line that has no LF keeps its bytes while it stays the last line; the hunk that ends lines matches only the end of `toString`, so it applies whatever the other hunks write for a section header.
- `GitConfig#set` adds a new variable after the last header or variable of its section's last occurrence, above the comments and blank lines that follow, as native `git_config_set_multivar_in_file` does, found in the one scan from the end that also tells whether the section exists. Upstream put it first in the section's first occurrence, so a guessed checkout wrote `branch.<name>.merge` before `branch.<name>.remote` to get native's order, and `git config user.email` went above `user.name`. A value set with `append`, as `git config --add` writes it, goes in the same place, not below the variable's last value. `checkout`, the command and the library's with a remote, now sets `remote`, removes `merge` and adds the new one, as native `install_branch_config` does, so an old `merge` goes and the new one follows `remote`. Like native's single-value writes there, a `remote` or `merge` that already has several values is left as it is, with native's `warning: branch.<name>.merge has multiple values` from the command, and the new `merge` is added below the section's last line, so the branch's upstream stays the first one. Removing a variable that was its section's only one removes the section as native `maybe_remove_section` (`config.c`) does: its headers, back to the variable or other section before it, and the blank lines up to the next other section. A UTF-8 byte order mark that starts the file stays, with its newline, as native keeps it. A comment in or next to the section, a header with a comment or more headers on its line, or another variable of the section in a later stanza keeps the header. A change after one that wrote below a value the file ends inside reads the config as written so far, as native's separate writes read the file, so a library call that queues several changes and saves once, as `addRemote` and `checkout` do, writes native's bytes. After a final `name = End\` line, native's first new header continues that value, so the first key is lost and the next one goes under a second header; Waffle writes the same bytes. Every other change keeps the parsed config, which a read would give back unchanged. A section header `set` adds is marked as a header, so the next change in the same call finds it.
- `GitConfig#toString` (upstream `src/models/GitConfig.js`) writes every section header through `sectionHeader`, which escapes `"` and `\` in the subsection name, as native `store_create_section` writes it. Upstream wrote them bare, so a branch named `feat"quote` produced a `.git/config` that native Git cannot parse.
- The `GitConfig` reader (upstream `src/models/GitConfig.js`) reads a variable's value up to the end of the line, as native `parse_value` does. Upstream's `VARIABLE_LINE_REGEX` matched the value with `.`, which stops at U+2028 and U+2029, so it dropped such a line: `git config user.name` reported no entry, and a guessed branch named with one could not read back its `branch.<name>.merge`. Around `=` only spaces and tabs are skipped, as native does; the value parser trims the rest.
- Upstream trimmed config lines and ref files with `String#trim`, which also strips U+2028 and U+2029. Native Git strips only its ASCII `isspace` set (space, tab, LF and CR; `ctype.c`), and those separators are valid in a ref name. These hunks follow native, all at Git v2.56.0:
  - The `GitConfig` reader (`src/models/GitConfig.js`) trims each line of ASCII whitespace only, so `branch.tail<U+2029>.merge` reads back whole. `String#trim` also removed a leading UTF-8 BOM, which native skips (`config.c`), so the reader now skips it on the first line explicitly; the stored line keeps it, so a rewrite keeps it too.
  - A section header ends at its `]`, as in native `get_base_var`, and the rest of the line may be more headers, then a comment or one variable, as native `parse_source` reads it. So `[checkout] # a<U+2028>b` is still a header, `[remote "origin"] fetch = <refspec>` holds that refspec, and in `[core][user] name = x` the last header owns the variable. Before, upstream refused each of these lines as a header: the variable was lost, and the variables below joined the section above. A header line that holds a variable is one entry, so `set` writes the header back, escaped as any header, with the new value below it, removing the variable leaves the header, and a new variable in that section goes below the header.
  - `deleteSection` removes by line, as native `repo_config_copy_or_rename_section_in_file` does: a line starting with `[` starts removal when `section_name_match` finds the section's name in its first header, and ends it otherwise. That match is native's, case and all: `[branch.x]` and `[branch "x" ]` name `branch.x`, a backslash in the quoted name escapes the next byte, and `[branch "a]b"]` names no section, as the header ends at its first `]`. It reads the lines as written, each with its own line ending, and parses what is left again, so a header line that a continued value holds still ends or starts removal, as in native, and removing the last section leaves the line above it ending in CRLF or LF as before. Upstream removed every entry whose own section matched, which differs only on a line with several headers: `[branch "x"]` followed by `[user][user] name = y` keeps the identity, `[user][branch "x"] remote = .` and the lines below it are kept, and `[branch "x"][user] name = y` goes with the branch's section.
  - The value parser skips only Git's `isspace` outside quotes. Upstream also dropped form feed and vertical tab, so `guess = true<FF>` read as `true` where native exits 128 with `bad boolean config value`.
  - A backslash before a newline continues a value onto the next line, as native `parse_value` reads it, inside quotes or not but not in a comment, and before CRLF too; at the end of the file it ends the value. A backslash before any other byte, a trailing space or tab included, is an escape, so it does not continue the value. Each line is scanned once, carrying whether it starts inside quotes, so reading a value continued over thousands of lines takes time linear in its length. The lines are joined as written, and the value parser drops the backslash and newline after writing the spaces before them, so `true \` above an empty line reads as `true `, as native reads it. Upstream read every line alone, so `x = format:%H\` kept its backslash and the next line was read as a line of its own. The continued value is one entry holding all its lines, so an unchanged file is written back as it was, and `set` or removal replaces every line of it. `configLines` (`src/git-refs.ts`) numbers each entry by the line it ends on, as native reports an error once the value is complete; a continuation at the end of the file counts one more line, as native's reader does.
  - `GitRefManager.writeSymbolicRef` (`src/managers/GitRefManager.js`) writes its target as given, as native `create_symref` does. It used to point HEAD at `refs/heads/tail` after `checkout -b tail<U+2029>` or a remote guess for that name.
  - `GitRefManager.resolve` follows a symbolic ref's target by that exact ref name, as `refs_resolve_ref_unsafe` does (`refs.c`): a target must pass `check_refname_format`, is never read as an object ID and never expanded by the lookup rules. Upstream passed it back through its own lookup, so `ref: <40 hex digits>` resolved as that object even when a ref of that name pointed elsewhere, and `ref: side` expanded to `refs/heads/side`. Contents that are neither an object ID nor a symbolic ref make the ref broken instead of being looked up as a name.
  - `GitRefManager.resolve` reads a loose ref as native `parse_loose_ref_contents` does (`refs/files-backend.c`), through `looseRefTarget`: it strips only trailing ASCII whitespace, accepts `ref:` followed by optional whitespace, ends a symbolic target at a NUL, and takes an object ID in either case followed by the end, a NUL or whitespace, lowercased. A ref whose line ends in CRLF, `FETCH_HEAD` with its tab-separated metadata, and an uppercase loose ID now resolve in `checkout` as they do natively.
  - `GitRefManager.resolve` reads each loose ref through `readLooseRef`, native `files_read_raw_ref`, which the core entry exports and the original `src/git-refs.ts` uses for every lookup too. Upstream read through any symbolic link and fell back to `packed-refs` whenever the read failed. So a link whose literal target is `refs/heads/drop` resolved to whatever that path named on disk, and checkout installed a different commit than the lookup before it found; a dangling link let the packed record show through. Now a link to a ref name under `refs/` is a symbolic ref, any other link is read through, and only a missing path or a directory falls back to `packed-refs`.
  - `GitRefManager.packedRefs` and `listRefs` read `packed-refs` through `readPackedRefs`, which follows `refs/packed-backend.c` byte by byte instead of upstream's `GitPackedRefs`: the `# pack-refs with: ` header (the space after the colon required, traits read up to a NUL as from a C string, unknown traits ignored, any other first comment fatal), a file that must end in LF (`verify_buffer_safe`), `sort_snapshot` for a file without the `sorted` trait, `<oid><isspace><name>` records with the ID in either case and optional `^<oid>` peeled lines, broken names kept out of lookups (`refname_is_safe`), and the `unexpected line` and `unterminated line` errors. A lookup is native's binary search (`find_reference_location`), so it reads only the record it finds; a listing reads every record under its prefix and fails on a malformed one. Its `without` gives the file a delete leaves, for the original `src/git-refs.ts` `deleteRef`: only when a deleted name is there, found by lookup as `is_packed_transaction_needed` does, so a malformed record elsewhere fails only a delete that rewrites the file; it writes every kept record anew under native's header, as `write_packed_entry` does: a lowercase object ID, one space and the name, and its peeled line, with a zero object ID and no peeled line for a broken name. Upstream's `deleteRefs` is left as published, since Waffle no longer calls it. Upstream trimmed the whole text with `String#trim`, so a last packed name ending in U+2029 read without it and replaced that branch's object; it also took a tab-separated record for none, a CRLF line for a name ending in CR, and a comment or a file without a final LF for valid input.
  - A config variable with no `=` is valueless and reads as boolean `true` rather than the string `"true"`, as native keeps it valueless; upstream's `bool` schema already accepts a boolean.
  - `GitShallowManager.read` (`src/managers/GitShallowManager.js`) reads `.git/shallow` as native `is_repository_shallow` does (`shallow.c`): it reads the bytes in `fgets` records of at most 1023 bytes, each record starts with an object ID in either case, and the rest is ignored. A CRLF line or an uppercase ID still marks the boundary. A record without an ID, including the remainder of a line longer than 1023 bytes, fails the command with `bad shallow line`, exit 128. The original `src/git-refs.ts` uses the same reader for `~` and `^` steps and reads the file whenever it parses a commit, as native does, so `checkout` of a name that resolves to nothing exits 1 as without the file. `merge` reads it first, because native parses HEAD's commit before it resolves its argument.
- Merge conflict markers use the label `HEAD`; a conflicted `mergeTree` completes clean index changes; `abortMerge` keeps binary bytes and removes merged additions.
- `parseBuffer` (tree entries) and `GitIndex.fromBuffer` (index paths) decode names with a fatal UTF-8 decoder instead of the lossy `Buffer#toString`. A name that is not valid UTF-8 throws an `EILSEQ` error that shows each invalid byte as `\xNN`. The original `src/git-names.ts` preflight reads every tree and index a command will use before it writes, and adds the parent directory to the message. Upstream would otherwise turn the byte into U+FFFD and write `ef bf bd` back. The ready-to-file upstream report is kept outside this repository.
- `readPackedRefs` refuses the whole `packed-refs` file when any record's name is not valid UTF-8, with `EILSEQ` naming the file and that ref; header traits are not decoded. Upstream decoded the file lossily, so deleting another packed branch wrote the raw name back as U+FFFD. The original `src/git-names.ts` `requireRefNames` reads it before `branch`, `rev-parse` and every command the preflight guards, so the command fails before it writes.
- `GitRefManager.listRefs` passes an `EILSEQ` error from listing `refs/` on. Upstream catches every error there and returns no loose refs, so a raw ref name hid every branch and tag.
- Checkout's `analyze` stops at a worktree directory that neither the target commit nor the index has, unless explicit paths are given. Nothing under such a directory can change, but upstream listed all of it. With that walk narrowed, the original `src/git-context.ts` `clean` scans without refreshing the index, so a checkout lists every directory before its first write, the stat refresh at the end of its walk.
- Checkout's `analyze` still emits a gitlink's own operation, and the worktree walker lists the gitlink's directory once, but the walk then skips every child of that directory, which is the submodule's work tree. Upstream returned the operation and then walked the whole submodule, deeper than `statusMatrix`, which stops at a gitlink. Native checkout leaves a submodule's work tree alone, and with this hunk every directory checkout lists has already been listed by the status scan that `stash push` runs before it writes.
- `GitIndexManager.acquire` writes the index through `index.lock`, as native Git does (`lockfile.c` `hold_lock_file_for_update` at v2.56.0). Upstream wrote `.git/index` in place behind an in-process lock only, so a concurrent native Git command could have its index write clobbered. The original `src/git-index.ts` `withIndexLock` creates the lock exclusively in the command's gitdir, beside the index upstream writes, before `add`, `commit`, `checkout`, `switch`, `merge`, `merge --abort`, `stash push`, `stash apply` and `stash pop` read anything, and holds it until the command ends, as native commands hold theirs. A held lock fails the command with exit 128 before it changes anything. While the command holds the lock, each write puts the new index in `index.waffle-new` and renames it over `.git/index`, so the lock is never released between two writes. `stash push` builds its stash without writing the index, so its only index write is the reset after the stash is saved, under the same lock. A write without a command's lock, such as the gentle stat refresh in `status` or a library call, takes the lock itself and compares the index's trailing SHA-1 checksum with the one it read, as native `verify_index` does (`read-cache.c`), before it renames. An index written with `index.skipHash` has an all-zero trailer, as another writer's can, so such an index is compared by the SHA-1 of all its bytes instead: a stat refresh never replaces another command's index whose trailer is zero too. Comparing file stats instead could miss another writer's index with the same size and a coarse or reset mtime. After the rename it caches the index's stats only if the inode is still its lock file's, so it never takes another writer's index for its own. The stat refresh skips its write when the lock is held or the index changed; any other write fails. The lock is created empty and exclusively first, and a failed create is never removed, since the lock may be another command's; only a later failure removes it. Every error path unlinks the lock or temporary file the command created, a lock already gone at release is not an error, as in native rollback, and the CLI removes both on SIGINT, SIGTERM and SIGHUP before it dies by the same signal, as native `tempfile.c` does. Like native, `checkout -b` and `switch -c` with no start point create the branch and attach HEAD without touching the index, so they take no lock.
- `writeObjectLoose` writes each loose object to a `tmp_obj_*` file beside it and renames that into place, as native `write_loose_object` (`odb/source-loose.c`) and `finalize_object_file` (`object-file.c`) do at Git v2.56.0. Like native `create_tmpfile` (`git_mkstemps_mode`, `wrapper.c`), it claims a temporary name by creating it empty and exclusively, and tries another when the name is taken, up to 16,384 names, then fails with `unable to create temporary file: File exists`. Only a name it created is ever written or removed, so a create that fails for any reason leaves another process's file alone. A failed write or rename removes the file and reports its own error; native also warns when that removal fails, and Waffle drops the removal's error silently. `writeBlob` passes its cache to `writeObjectLoose`, which holds the file in the command's `heldFiles` from its create, before any byte is written, until its rename returns, so the CLI removes it on SIGINT, SIGTERM or SIGHUP. Native does not: it leaves a temporary object behind on a signal for `git gc` to collect, and Waffle has no `git prune`. Upstream wrote the object's own path, so a write cut short by ENOSPC left a truncated object that every later write took as present and native Git could not read.
- `GitWalkerFs#readdir`, the work-tree walker under `statusMatrix`, `add`, checkout and `stash`, skips every entry named `.git` and the repository's metadata directory wherever it lives. Upstream listed both as work-tree content: a forced `statusMatrix` (`add -A -f`) staged `.git/*`, and a separate gitdir inside the work tree (`git init --separate-git-dir work/meta work`) showed as untracked, so `stash push -u` unlinked its `HEAD`. Native `treat_path` (Git v2.56.0, `dir.c:2444`) skips every `.git` entry. Native still walks a separate gitdir inside its own work tree as untracked content. The walker compares paths by name, so the original `src/git-command.ts` and `src/git-revision.ts` take the working directory's `realpath` and `src/git-context.ts` `findGitdir` returns the gitdir's: a trailing `/` or `.`, a symbolic link to the work tree, or a gitfile that names the gitdir through one all compare equal. The hunk only keeps metadata out of listings: hidden there, a metadata path looks free to checkout, so on its own it would let a branch that tracks `meta/config` overwrite the live config. The original `src/git-names.ts` preflight, which reads the index and every tree a command will install before it writes, refuses any path inside a separate gitdir that lives in the work tree, and any path with a component the tree parser reserves (next item), with `invalid path '<path>'` and exit 128. `add` and `stash push -u` check the new work-tree paths they would stage or save the same way before they write: their status scan passes upstream's `refresh: false`, so it does not write refreshed stats to the index first. `src/git-context.ts` refuses a gitfile, or a `.git` symbolic link, that resolves to the work tree itself, where every work-tree file would be metadata. A gitfile's path is resolved as given, so `alias/../meta` leaves the directory `alias` links to, as in native Git. Path operands follow native `prefix_path_gently` (`setup.c`): a relative operand is the working directory's real path plus the operand by name, and `add` refuses one beyond a symbolic link (`has_symlink_leading_path`); an absolute operand is normalized by name and reaches the work tree by name or through the first prefix whose real path is the work tree (`abspath_part_inside_repo`). The Waffle adapter's `realpath` is the kernel's `resolvePath`, and it follows a final symbolic link as POSIX `realpath` does, up to Linux's 40 links. A gitdir above the work tree, as `git init --separate-git-dir=q q/work` makes, works as it does natively: its own entries are outside the work tree.
- `statusMatrix({ nested: true })`, which `status`, `add` and `stash push` ask for as the commands that list untracked entries, walks the work tree with `WORKDIR({ nested: true })`. `GitWalkerFs#readdir` marks a directory that lists `.git`, under any ASCII case with `core.ignoreCase` as a case-insensitive filesystem finds native's `stat` of it, and that the index has nothing under and no gitlink for, when the command's `nestedRepository` hook says it holds a repository of its own, and `statusMatrix` lists it as one untracked row named with its `/`, `sub/`, as native `treat_directory` (`dir.c`, Git v2.56.0) does. Inside it the walk lists only what HEAD has, so those rows hold the work tree's real files, and drops everything else without entering it. Upstream walked into it and listed every file, so `status` listed its files, `add -A` staged them as the outer repository's, and `stash push -u` saved them into the outer stash and deleted them from the nested work tree. Every other walk, checkout's and `stash apply`'s among them, still lists every file inside it, so a path they write there is checked against the work tree's file and refused as before. A directory the index has a gitlink for is that one entry, as native's untracked walk never enters a submodule, so `add -A` keeps the gitlink and `stash push -u` neither saves nor deletes the files under it. `statusMatrix` marks the directory from the staged gitlink it walks beside it, and with `core.ignoreCase` the walk finds the gitlink under any ASCII case, so a gitlink `sub` names a directory a case-insensitive filesystem lists as `SUB`, with or without a repository in it, as native's `index_name_is_other` and `directory_exists_in_index` look names up with `ignore_case`. The directory itself is still read, as checkout's walk reads it, so `stash push` refuses a name Waffle cannot read before it writes the stash, not during its reset. Other walks still list them, which keeps the submodule rule below. The ignore checks read the row as the directory `sub/`, whatever HEAD has under it, so a `sub/` rule or an ignored directory above it hides it. The row stands beside what HEAD or the index has at that path: HEAD's files under it, a gitlink only HEAD has, or a file the repository replaced, which keeps its own row: `map` gives both rows as one array, which `statusMatrix`'s `reduce` tells from a row because a row starts with its path. `core.ignoreCase` comes from the command's hook, which parses it when the walk reads the root, so a command that walks the work tree this way refuses a bad value as native's config read does, and `config` does not. Names compare with ASCII letters folded only, as native's `fspathcmp` folds them, so a gitlink `ä` does not name a directory `Ä`. The walk reads the index's directories and gitlinks once, only for a directory that lists `.git` or with `core.ignoreCase`, and a directory without `.git` costs nothing more. These checks live in `GitWalkerFs` methods that `readdir` and `statusMatrix`'s `map` call only for a directory or entry that can need them, so the two functions every entry runs stay close to upstream's size, and the JIT compiles no more for them. See [Native Git nested repositories](#native-git-nested-repositories).
- The tree parser's reserved-name rule (native `verify_path` with `protectNTFS` and `protectHFS`: `.git` in any case, with trailing dots or spaces, the `git~1` short names, NTFS streams and HFS+ ignorable code points) moves unchanged into `isReservedEntryName`, which the `managers` entry exports. Upstream checked it only when it parsed a tree, so Waffle staged and committed names such as `.GIT/x`, `.git ` or `git~1` that it then could not read back. The preflight applies the same rule to each component of an index path and of a new work-tree path, so `add`, `add -A -f` and `stash push -u` refuse them. Upstream's rule is broader than native's, and Waffle keeps it rather than stage a name its own tree parser rejects. Native Linux Git refuses `.git` in any case, with trailing dots or spaces, and `git~1`. With `protectNTFS` and `protectHFS` both on, it still accepts `git~2` through `git~9` and `.git~1` through `.git~9`, which upstream rejects as 8.3 short names. Native also accepts the HFS+ spelling `.g\u200cit`, because `protectHFS` is off on Linux. Waffle refuses all of these, a deliberate deviation. Native `stash push -u` silently drops the names it refuses from the stash and deletes them; Waffle refuses the command instead. `status` still lists them as untracked, as native does.
- `GitIndex#insert` (upstream `src/models/GitIndex.js`) takes a `replace` option for native `add_index_entry`'s `ADD_CACHE_OK_TO_REPLACE` (`check_file_directory_conflict`, `has_dir_name` and `has_file_name` in `read-cache.c` at Git v2.56.0). A new stage-0 entry conflicts with a stage-0 file at any of its parent directories and with every stage-0 entry below it. With `replace`, those entries leave the index; without it, the insert throws native's `'<path>' appears as both a file and as a directory` and changes nothing. The callers whose native counterparts pass the flag set it: `add`'s `stagePaths` in `src/git-index.ts` (`add_to_index`), checkout and `merge --abort` (`unpack_trees`), the clean entries of `merge`, and `reset -- <path>` (`update_index_from_diff`). Upstream's exported `updateIndex` refuses, as native `update-index --add` does without `--replace`. Upstream's library `stash` apply (`applyTreeChanges`, which the CLI's `stash apply` does not use) and library `cherryPick` refuse too. Like native `stash apply`, the stash apply takes `index.lock` exclusively before it reads any stash tree and holds it across every pass to its one index write. It works out every pass first and applies every index change, staged deletions and conflicts between the changes included, to the index in memory; it also checks the work-tree obstructions native's `unpack_trees` refuses before it writes (a file written or removed where a directory is, a directory made where a file is, a path below anything but a directory), against the work tree as the earlier ops in every pass leave it, with native's `Your local changes to the following files would be overwritten by merge` message. Only then does it write the work tree, pass by pass, and the index once. Each pass is worked out from the two stash trees alone: every path it visits is tracked in the stash, so it is applied whatever the work tree's ignore rules say, as native applies it; upstream skipped ignored paths, and with the passes worked out first a stash whose index removes an ignore rule lost the unstaged edit the rule had matched. So a stashed file `d` over a staged `d/x`, two queued changes that conflict, a directory where a later pass writes a file, or a lock another Git command holds, leaves the work tree and index as they were, and no other command stages between the passes; native keeps `d/x`, records `d~Stashed changes` at stage 3 and exits 1, a conflict upstream's apply cannot record. Library cherry-pick moved the branch and only then took the lock to apply the new commit, so a held lock left HEAD ahead of the index and work tree; when it will move the branch it now holds `index.lock` from its local-changes check through its merge, branch update and one index write, as native does. The stat refreshes rewrite an entry at its own path, which cannot conflict. The index changes are validated as a whole before anything is written, but the work-tree writes are not atomic: a filesystem error partway through them (no space, a failed index rename) can leave part of the work tree applied. Atomic per-file replacement is follow-up work. Upstream inserted beside the conflicting entries, so `add d/x`, after the tracked file `d` became a directory, left both `d` and `d/x` in the index. Native `commit` and `write-tree` refuse that index with `You have both d and d/x`, and Waffle's `commit` reported nothing to commit. As in native, only the conflicting stage leaves: when `d` has conflict stages beside its stage-0 entry, `add d/x` removes the stage-0 entry, `d` keeps the others and stays unmerged, and `commit` still refuses. To find entries below a path without scanning the whole index on every insert, the index keeps the set of directories its entries have used since the first insert. A removal leaves its directory in the set, so a stale name only costs one scan.
- Checkout, as `stash push` resets the work tree with it, follows native `checkout_entry` and `reset --hard`:
  - `FileSystem#writelink` removes what is at the path before it creates the link, so a retargeted tracked link no longer fails with `EEXIST`. It passes the target's bytes to `symlink` instead of decoding them as UTF-8, so a target that is not valid UTF-8 is written unchanged. With `core.symlinks` false it writes the link as a regular file holding its target, as native's checkout does, and checkout stages the tree's link mode for it, not the file's.
  - A forced checkout rewrites a file whose work-tree mode differs from the commit's, so a stashed `chmod +x` is reset. Upstream compared only content. When the command's `core.fileMode` is false, only a change of the executable bit is left alone, as native `ie_match_stat` ignores it; a file a symbolic link replaced is still restored.
  - The work-tree walker reads `core.fileMode` from the command's hook, parsed as native does, instead of upstream's config schema, which refuses `0`.
  - A file whose size is not the nonzero size its index entry recorded has changed, as native `ie_match_stat` decides without reading it (`read-cache.c`). The work-tree walker marks it after hashing, `statusMatrix` lists it as modified, checkout refuses to overwrite it unless forced, a forced checkout rewrites it, and a stat refresh does not record its new stats. The whole-tree guard that refuses any local change before `checkout`, `switch`, `merge` and `stash apply` (`clean` in `src/git-context.ts`) passes a new `statusMatrix` option, `sizeChanges: false`, so such a file is refused only where the command writes it: native carries it across a switch that leaves it alone. That per-path refusal exits 1, as the guard's does. Upstream trusted the hash of the converted content, so a CRLF edit to a file its attributes make LF looked clean: `status` listed nothing, `stash push` skipped it, and `checkout` overwrote it.
  - `add` decides which tracked files to read again as native `ie_match_stat` does: a file whose stats differ from its stage-0 entry outside the racy window has changed, whatever its content hashes to. The walker marks it, and a new `statusMatrix` option, `statChanges: true`, which only `add` passes, lists it as modified. So `add -A` stages a mode or type change that keeps the blob, and `core.safecrlf` judges a file whose times alone changed, while a file whose stats match is not read and never judged. Upstream compared the converted content only.
  - `stash push` finds a change of mode alone as native's `ie_match_stat` does, from the stats the status walk already read: a new `statusMatrix` option, `modeChanges: true`, which only `stash push` passes, lists a file whose work-tree mode differs from its index entry as modified, a change of file type always and the executable bit only with `core.fileMode`. With `core.symlinks` false a regular file where the index has a link is that link, as `ce_mode_from_stat` keeps it, so a tracked link checked out as a file is no change. The push takes no second pass over the work tree for it.
  - A regular file is executable when its owner may execute it, as native `ce_permissions` decides. Upstream's `normalizeMode` counted any execute bit, so a 0644 file made 0654 read as `100755`, and a forced checkout rewrote it and dropped the group bit.
  - A stat refresh keeps the index entry's mode, as native `refresh_cache_ent` does. Upstream inserted the work-tree stats whole, so with `core.fileMode` false a queued refresh could record the executable bit the checkout had just reset.
  - The directories a checkout's deletions leave empty are removed after it by the original `src/git-worktree.ts`, not by a hunk; see [Native Git line endings and work-tree cleanup](#native-git-line-endings-and-work-tree-cleanup).
- `FileSystem#read` no longer converts line endings itself. Upstream converted CRLF only for `core.autocrlf` `true`, by decoding the bytes as UTF-8, which stripped a byte order mark, and it ignored `.gitattributes`, so it changed binary and `-text` files native leaves alone. The hunk hands the bytes to the command filesystem's `waffleCommand.toGit` hook, the original `src/git-convert.ts` (same section). A filesystem without the hook, such as a direct library call, gets the bytes as they are. A read passes `waffleWrite` only when its bytes are about to become an object, so the hook checks `core.safecrlf` only then: `stash push` passes `true`, and `add`'s `readBlob` (`src/git-index.ts`) passes `'checked'`, which refuses as `true` does without a warning, because `add` checks each phase's paths and prints their warnings before it reads them (same section).
- The index parser checks the version before the checksum, as native `verify_hdr` does, and does not verify an all-zero checksum, which `index.skipHash` and `feature.manyFiles` write. It refuses what it cannot read or compare as native does, with a plain error that names it instead of upstream's internal error. A version 3 or 4 index is refused; native writes version 3 for intent-to-add and skip-worktree entries, which sparse checkouts use, and version 4 for `feature.manyFiles`. An assume-unchanged entry is refused too, because native leaves its file alone where upstream would compare it. Upstream stopped reading after the entries; the parser now walks the extensions and refuses one whose signature does not start with `A`-`Z`, which native requires a reader to understand (`read_index_extension`): a split index (`link`) keeps most entries in a shared file and a sparse index (`sdir`) stores directories, so writing the index back would lose entries. Optional extensions such as `TREE`, `UNTR` and `FSMN` are still dropped on the next write, as before. A command that reads the index exits 128 before it writes anything; one that never reads it, such as `git branch new`, works as in native.
- `GitIgnoreManager.isIgnored` matches patterns without case only with `core.ignoreCase`, as native's exclude matching (`WM_CASEFOLD` when `ignore_case`). Upstream built node-ignore with its default `ignorecase: true`, so an exclude `N` hid an untracked `n` from `status` and let `stash apply` overwrite it. It reads the setting from the command's hook, parsed when the command started, or from the config without one.
- `statusMatrix` passes its resolved gitdir to `GitIgnoreManager.isIgnored`. Upstream passed only `dir`, so the ignore check read `<dir>/.git/info/exclude` through a `.git` file: `ENOTDIR` on Waffle's filesystem, and the separate gitdir's exclude rules skipped on Node.
- `_isDescendent`, behind `isDescendent`, stops at a commit listed in `.git/shallow` before it compares that commit's parents with the ancestor. Native Git grafts a shallow commit as having no parents (`shallow.c` `register_shallow`, `commit.c` `parse_commit_buffer` at v2.56.0), so `branch -d` saw a branch behind the boundary as merged and deleted it. Upstream already skipped the parents when it queued them, but compared them first.
- `loadPackIndex` first takes an index only beside a regular `.pack` file, as native `add_packed_git` registers it, and skips a pack whose index it cannot open for any reason, as `open_pack_index` does; both come before the version check, so neither an unreadable index nor a version 1 index without its pack fails a lookup. It then checks the index as native `load_idx` does (`packfile.c` at v2.56.0): at least 1064 bytes, version 2 or no signature, a fan-out table that never decreases, and the exact version 1 size or the version 2 size range. An index native refuses, or one that cannot be read, is skipped by `readObjectPacked`, `hasObjectPacked` and `expandOidPacked`, as `open_pack_index` failures make native skip the pack. Upstream failed every lookup on such an index, so a truncated `.idx` sorted before a healthy pack broke reading packed commits. A valid version 1 index beside its pack, which upstream cannot parse and silently skipped in prefix lookup (a prefix it shares then looked unique), is refused with an error whose `code` is `UnsupportedPackIndex`, so `branch -D`, whose commit lookup only reports a non-commit, can delete without it. `packIndexObjects` exports an index's sorted object IDs through the command's pack index cache, so `src/git-abbrev.ts` reads each index once per command with the object reads; it gives `null` for an index without its pack, which native never registers, and `undefined` for a registered pack's refused index, which native's object count treats as unreadable.
- `mergeTree` returns the tree of a conflicted merge's result, conflict markers included, on the `MergeConflictError` it returns, as `data.tree`. Upstream built that tree and dropped it; native merge-ort records it as `AUTO_MERGE` (`merge-ort.c` `merge_switch_to_result`), which `src/git-merge.ts` writes (see [Native Git merge state](#native-git-merge-state)).
- `resolveCommit` and `_readCommit` keep the commit object's bytes in the result's `bytes`, in both the core and managers entries, where both ship. `git log --format` (`src/git-log-format.ts`) reads `%s` from the bytes the walk already read, as native formats from its commit buffer, instead of reading each commit again; upstream's parsed message has been decoded as UTF-8, which loses bytes that are not.

Further upstream files the rules above follow: `branch.c` (`install_branch_config`), `builtin/reset.c` (`update_index_from_diff`), `symlinks.c` (`has_symlink_leading_path`), and `unpack-trees.c` (`unpack_trees`).

## Process load

`packages/waffle/vfs/kernel/proc-load.ts` implements the exponential moving average used by
[Linux](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/kernel/sched/loadavg.c)
and its [load-average header](https://github.com/torvalds/linux/blob/007722b8211f7b34fdf21b1e6a9c32497633ea29/include/linux/sched/loadavg.h).
Waffle computes decay weights from the three time windows and samples process rows on its
kernel clock. It has no scheduler run queues or interrupt ticks. No Linux source was copied.
