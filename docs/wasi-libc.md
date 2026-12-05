# Guest libc and inherited descriptors

Waffle preserves child binding numbers exactly. Before worker instantiation it reserves every incoming target, then places each filesystem preopen in the lowest free descriptor starting at 3. Root is fd 3 normally, fd 4 with an inherited fd 3, and fd 10 with inherited fds 3 through 9. A sparse target such as 1,000,000 does not move root above that target. Multiple preopens fill the remaining lowest gaps in declaration order.

`fd_prestat_get` reports only actual preopens. Open inherited descriptors return `BADF`, not a fabricated preopen or `NOTSUP`. Rights and filesystem ownership remain attached to the moved preopen. Binding placement and installation finish before WebAssembly instantiation, including its start section. Direct `Wasi` callers that install inherited descriptors supply the same targets through `reservedFds` before calling `descriptors.inherit`.

## Why libc must be rebuilt

Unchanged wasi-libc stops preopen discovery at the first `BADF` from `fd_prestat_get`. An inherited fd 3 therefore prevents it from discovering root at fd 4. Waffle cannot fix a precompiled third-party scanner without lying about descriptors or translating guest fd numbers. Ordinary unmodified binaries still work when their preopens precede every non-preopen; fd-3 inheritance requires rebuilding the guest scanner.

The shared sysroot applies three patches against wasi-libc revision `2e6fb9d8ee0cdf9e431fbcabe8af3115de000a13`, shipped by wasi-sdk 34.0:

1. `patches/wasi-libc/preopen-scan.patch`: after a prestat `BADF` it probes `fd_fdstat_get`. Success skips the open non-preopen, `BADF` ends the scan, and other errors take libc's existing fatal error path. Lowest-free placement guarantees all preopens precede the first empty slot. Discovery cost depends on that occupied prefix, never on a sparse high target.
2. `patches/wasi-libc/command-cwd-startup.patch`: calls `__waffle_init_command_cwd()` from Preview 1 `_start` (`crt1-command.c`) before `__wasm_call_ctors()` and `main`. The default `libc.a` ships a weak no-op definition so ordinary stock-WASI commands and reactors (`crt1-reactor.o`) do not import `runtime_proc.cwd`. Commands that opt in link `lib/wasm32-wasip1/waffle-command-cwd.o` from the same patched sysroot. That object reads Waffle's `runtime_proc.cwd` import, validates that the bytes form a non-empty, NUL-free, absolute UTF-8 path, and installs it directly into libc via `__wasilibc_set_initial_cwd()` in `chdir.c` without touching `PWD`, probing preopens, or checking guest filesystem access. Keeping `__wasilibc_set_initial_cwd()` in `chdir.o` pulls in `__wasilibc_find_relpath_alloc` so relative opens resolve against the kernel cwd even when the guest never calls `chdir()`. When an `exec` keeps only stdout and omits `/`, startup still installs the kernel cwd so `getcwd()` reports it while filesystem calls fail without a preopen.

3. `patches/wasi-libc/signals.patch`: POSIX signals over Waffle's kernel, described in [Signals](#signals).

## Signals

The patched `libc.a` provides `sigaction`, `signal`, `sigprocmask`, `pthread_sigmask`, `sigpending`, `raise`, `abort`, the `sigset_t` helpers (`sigemptyset`, `sigfillset`, `sigaddset`, `sigdelset`, `sigismember`), `psignal` and `strsignal`. `<signal.h>` declares them without `_WASI_EMULATED_SIGNAL`, and `sigset_t` has musl's 128-byte layout. There is one implementation: wasi-libc's emulation of `signal` and `raise` is gone.

- The kernel keeps each signal's disposition, pending delivery and blocked bit (see [the host ABI](host-abi.md#signal-mask)). libc keeps only the handler data, because the kernel cannot call into the image. `sigaction`'s `old` result reads the disposition from the kernel, so after `exec` it reports an inherited `SIG_IGN`, and passing that result back keeps the signal ignored.
- A handled signal runs at the next `sigprocmask`, `pthread_sigmask` or `raise` call that finds it deliverable. WebAssembly has no preemption, so an asynchronous signal never interrupts other code. A blocking wait still returns `EINTR` for it, and its handler runs at the next of those calls. Unblocking a pending handled signal runs its handler before `sigprocmask` returns.
- Handlers run with `sa_mask` and, unless `SA_NODEFER`, the signal itself blocked. `SA_RESETHAND` restores the default first. `SA_SIGINFO` handlers receive `si_signo` and `si_code = SI_USER`, with no `ucontext`.
- The mask is per process. Images that use these calls are single-threaded, so `pthread_sigmask` changes the process mask.
- `SIGKILL` and `SIGSTOP` reject a new action with `EINVAL`, and masking them does nothing. Waffle has no stopped processes, so actions for `SIGTSTP`, `SIGTTIN` and `SIGTTOU` are recorded in libc and never reach the kernel.

`abort()` ends a Waffle command with `SIGABRT`. `abort.c` calls a weak `__waffle_abort` hook that the signal object defines. As in musl's `abort.c`, the hook raises `SIGABRT`; if a handler returns, or `SIGABRT` is blocked or ignored, it blocks every signal, restores `SIGABRT`'s default, raises it again and unblocks it. `waffle-command-cwd.o` holds a strong reference to the hook, so every program linked with it pulls in the signal object; the linker drops the reference itself, and the program imports `runtime_proc.signal` and `runtime_proc.signal_mask` only when it reaches `abort()` or a signal call. A program that links any signal call also resolves the hook. A program linked with neither, as for a stock WASI host, leaves the hook unresolved, because the linker does not pull an archive member for a weak reference: its `abort()` stays a trap and it imports nothing from `runtime_proc`.

`-D_WASI_EMULATED_SIGNAL` changes nothing, and `libwasi-emulated-signal.a` stays as an empty archive. Programs and build systems that still pass `-lwasi-emulated-signal` link unchanged and get the `libc.a` implementations.

## Build and link

Pin Waffle to an exact merged Git commit in each consumer, keep `waffle` in Bun's `trustedDependencies`, and install with the consumer's lockfile. Do not copy the libc patches into each consumer: invoke the script from that same pinned Waffle checkout.

The script needs wasi-sdk **34.0**, CMake **3.26+**, Ninja, curl, tar, patch, sha256sum, Linux `setsid`, and GNU `timeout`. It verifies the SDK's libc revision and the downloaded source archive's SHA-256. Each command owns a process group, with a 600-second timeout (override `WASI_LIBC_COMMAND_TIMEOUT_SECONDS`). Its uniquely owned source/build/download directory is removed on success, failure, SIGINT and SIGTERM only after descendants stop; if cleanup cannot be verified, the script retains scratch and prints its path. Compiler intermediates use that owned scratch through `TMPDIR`, `TMP`, and `TEMP`. The output must not already exist; the script never deletes an existing output directory. Choose and verify a data-volume scratch root and output before running a build.

Set `WASI_SDK_PATH` to the wasi-sdk 34.0 directory, put CMake and Ninja on `PATH`, and set `WASI_LIBC_SCRATCH_ROOT` to a scratch directory:

```sh
# Substitute the pinned Waffle checkout and a new consumer-owned output directory.
bash "$WAFFLE_CHECKOUT/scripts/build-wasi-libc.sh" "$PATCHED_SYSROOT"
# Stock-WASI link (no runtime_proc.cwd import):
"$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1 \
  --sysroot="$PATCHED_SYSROOT" guest.c -o guest.wasm
# Waffle Preview 1 command link (shared runtime_proc.cwd startup before constructors):
"$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1 \
  --sysroot="$PATCHED_SYSROOT" guest.c \
  "$PATCHED_SYSROOT/lib/wasm32-wasip1/waffle-command-cwd.o" -o command.wasm
```

Use that sysroot for the final link, not only for compiling sources. Rust/Bun consumers that explicitly link wasi-sdk libc must disable Rust's self-contained libc selection and point their final linker at this sysroot rather than the SDK's stock libc. Preview 1 commands using `tools/program-build-tools.ts` pass `{ commandCwd: true }` to `wasiBuildConfiguration` or `wasiBuildEnvironment` and `{ commandCwd: "shared" }` to `verifyWasiGuest`. `tools/program-optimize.ts` keeps `__waffle_init_command_cwd`, `__wasilibc_set_initial_cwd`, and `__wasm_call_ctors` un-inlined so both final-linked and `wasm-opt`-optimized guests prove `_start` runs `__waffle_init_command_cwd` before constructors and `__main_void`, and calls `runtime_proc.cwd` before `__wasilibc_set_initial_cwd`. Do not layer a second scanner override, synthetic prestat result, or per-program `PWD`/`runtime_proc.cwd` startup hook on top. `tools/wasi-command-startup-inventory.ts` tracks every build route, pending program cutover, reactor, host command, Git's JavaScript interpreter, and standalone stock-WASI lane against both live sources and final linked imports. Existing stock-WASI/P1 benchmarks (such as `packages/waffle/tooling/vfs-guest.ts`) keep their standalone route and are verified with `verifyStandaloneWasiModule` without requiring Waffle's patched libc scanner or 256 MiB memory cap. The output belongs to the consumer and can be removed after all guest builds using it have finished.

## Regression gate

`bun run test:libc` builds the patched sysroot, compiles the original C preopen fixtures, compiles and optimizes (`wasm-opt`) final-linked C and Rust command-cwd startup proofs plus a reactor negative control, generates and runs the stock VFS benchmark guest through its real route, verifies linked admission through the startup inventory, and removes its entire temporary tree afterwards. Set `WASI_SDK_PATH`, `WASI_LIBC_SCRATCH_ROOT`, `WASM_OPT`, and `WASMTIME` when their defaults are not appropriate. CI runs this gate separately; ordinary `bun test` explicitly skips the real-libc cases if their generated fixtures are absent.

The gate also builds `tests/fixtures/signal-guest.c` against the patched sysroot and runs each case natively on Linux, in Bun, and in Chromium, Firefox and WebKit on real runtime Workers; every run must print and end as Linux does. It checks that adding `-D_WASI_EMULATED_SIGNAL -lwasi-emulated-signal` produces the same bytes, that `libwasi-emulated-signal.a` defines no symbols, that the signal guest resolves `__waffle_abort`, and that `tests/fixtures/abort-guest.c`, which calls `abort()` alone, imports nothing from `runtime_proc` and traps on Wasmtime. The same guest linked with `waffle-command-cwd.o` must end with `SIGABRT` in Bun and in each browser. Every artifact verified as a Waffle command (`commandCwd: "shared"`) that links `abort` must resolve the hook and import its signal calls.

The gate checks all required layouts, multiple preopens, a parent closing its transferred descriptor, root lifetime and rights, bounded discovery with fd 1,000,000, real fdstat errors, literal fd-3 writes, constructors, and a real Wasm start section. Its start-section wrapper preserves LLD's imported-memory initializer before calling libc. Generic worker bootstrap is exercised with the libc guest, not an adapter-side preopen relocation. An unchanged libc guest demonstrates the fd-3 limitation. The patched ordinary guest and the reactor control also run with no `runtime_proc.cwd` import on unmodified Wasmtime and Node WASI. The C and Rust command-cwd proofs run through both the Node command harness (`tools/program-wasi-command.ts`) and real Waffle `spawn` and `exec` workers from non-root UTF-8 directories with `PWD` absent and forged, before constructors, and across a stdout-only `exec` that retains no `/` preopen.

Fast controlled-stub tests in `tests/libc-tooling.test.ts` cover direct and nested process-group interruption/timeouts and verify that compiler temporaries remain in owned scratch, not `/tmp`. They run on Linux without downloading or compiling libc.
