import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  verifyStandaloneWasiModule,
  verifyWasiGuest,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "./program-build-tools.ts";

export type LegacyCwdAdapterKind =
  | "legacy-per-program-runtime-proc-cwd"
  | "legacy-pwd-adapter"
  | "legacy-pwd-adapter-cooperative"
  | "missing-cwd-startup";

export type RouteProducerKind =
  | "c-command"
  | "rust-command"
  | "c-reactor"
  | "c-fixture"
  | "rust-fixture"
  | "wat-bench"
  | "wasm-library"
  | "js-interpreter"
  | "host-command"
  | "library-crate"
  | "meta-package"
  | "native-relay"
  | "external-engine";

export interface SourceEvidence {
  readonly file: string;
  readonly pattern: RegExp;
  readonly description: string;
}

interface BaseStartupRoute {
  readonly id: string;
  /** Directory name under `packages/`, or `null` for external third-party engines. */
  readonly packageName: string | null;
  readonly producer: RouteProducerKind;
  readonly commands: readonly string[];
  /** Relative path to the owning build script, source, or package entry (or `null` if external). */
  readonly buildRoute: string | null;
}

export interface SharedCrtRoute extends BaseStartupRoute {
  readonly status: "shared-crt";
  readonly linkedAdmission: "waffle-command-cwd.o";
  /** The sysroot triple the route links; omitted for `wasm32-wasip1`. */
  readonly target?: WasiTarget;
  readonly sourceFiles: readonly string[];
  readonly note: string;
}

export interface PendingCutoverRoute extends BaseStartupRoute {
  readonly status: "pending-cutover";
  readonly legacyAdapter: LegacyCwdAdapterKind;
  readonly legacyEvidence: readonly SourceEvidence[];
  readonly cutoverNote: string;
}

export type StandaloneAdmissionProfile =
  | "patched-libc-capped"
  | "patched-libc-signals"
  | "stock-wasi-no-runtime-proc"
  | "direct-abi-probe";

export interface StandaloneStockWasiRoute extends BaseStartupRoute {
  readonly status: "standalone-stock-wasi";
  /**
   * Linked admission profile for this standalone artifact:
   * - `"patched-libc-capped"`: compiled against Waffle's patched libc + 256 MiB cap, without any `runtime_proc` import or `__waffle_abort`.
   * - `"patched-libc-signals"`: compiled against Waffle's patched libc + 256 MiB cap without `runtime_proc.cwd`, linking libc's signal calls and abort's `__waffle_abort` hook.
   * - `"stock-wasi-no-runtime-proc"`: genuine stock-WASI or raw-Wasm route without Waffle's patched scanner/256 MiB cap and without any `runtime_proc` import.
   * - `"direct-abi-probe"`: explicit low-level ABI probe that declares its own `runtime_proc.cwd` import without shared CRT startup.
   */
  readonly admissionProfile: StandaloneAdmissionProfile;
  readonly reason: string;
  /**
   * The shared-crt route whose artifact the same builder links with `waffle-command-cwd.o`.
   * Only then may the builder name the startup object; the standalone artifact's own exact
   * import check keeps it out of this route's link.
   */
  readonly startupLinkedSibling?: string;
}

export interface NonWasiRuntimeRoute extends BaseStartupRoute {
  readonly status: "non-wasi-runtime";
  readonly reason: string;
}

export interface BlockedSourceDraftRoute extends BaseStartupRoute {
  readonly status: "blocked-source-draft";
  readonly sourceFiles: readonly string[];
  readonly buildRouteWiring: "shared-crt";
  readonly limitation: string;
}

export type WasiCommandStartupRoute =
  | SharedCrtRoute
  | PendingCutoverRoute
  | BlockedSourceDraftRoute
  | StandaloneStockWasiRoute
  | NonWasiRuntimeRoute;

/**
 * Single authoritative build-route and linked-admission inventory for Waffle's
 * Preview 1 command-cwd startup (`waffle-command-cwd.o`).
 *
 * Every workspace package under `packages/`, every maintained C and Rust
 * Preview 1 producer, every intentional standalone stock-WASI route/bench,
 * reactors, Git's JavaScript interpreter, host commands, and external engines
 * are classified here and verified against both live source/build routes and
 * final linked WebAssembly artifacts.
 */
export const WASI_COMMAND_STARTUP_INVENTORY: readonly WasiCommandStartupRoute[] = [
  // Shared CRT startup foundation & final-link C / Rust proofs
  {
    id: "waffle-proof-c-command-cwd",
    packageName: "waffle",
    producer: "c-command",
    commands: ["command-cwd-c"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/command-cwd-guest.c"],
    note: "Final-link C command proof linked against patched sysroot + waffle-command-cwd.o.",
  },
  {
    id: "waffle-libc-posix-wiring-fixture",
    packageName: "waffle",
    producer: "c-command",
    commands: ["libc-posix-wiring"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/waffle/tests/fixtures/libc-posix-wiring.c",
      "packages/waffle/tests/fixtures/libc-fixture.h",
    ],
    note: "Linux-compatible libc fixture compared with native output on Waffle Workers.",
  },
  {
    id: "waffle-proof-rust-command-cwd",
    packageName: "waffle",
    producer: "rust-command",
    commands: ["command-cwd-rust"],
    buildRoute: "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/command-cwd-rust.rs"],
    note: "Pinned Rust 1.98.1 command linked with -Clink-self-contained=no against the Waffle sysroot's CRT + waffle-command-cwd.o.",
  },
  {
    id: "waffle-rust-thread-sysroot-fixture",
    packageName: "waffle",
    producer: "rust-fixture",
    commands: ["threads-waffle"],
    buildRoute: "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/threads.rs"],
    note: "Pinned Rust 1.98.1 std::thread fixture linked against the Waffle threads sysroot's CRT + waffle-command-cwd.o, for the front-end thread route.",
  },
  {
    id: "waffle-c-thread-cwd-probe",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["c-threads-cwd"],
    buildRoute: "packages/waffle/scripts/build-c-thread-fixture.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/threads-c.c"],
    note: "Link probe: the C pthread fixture linked against the Waffle threads sysroot's CRT + waffle-command-cwd.o, with its exact imports checked. It runs once a thread route serves runtime_proc.",
  },
  {
    id: "waffle-proof-c-posix-modes",
    packageName: "waffle",
    producer: "c-command",
    commands: ["posix-modes"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/posix-modes-guest.c"],
    note: "File modes, umask, identity and mkstemp proof linked against patched sysroot + waffle-command-cwd.o; the same source also builds natively.",
  },
  {
    id: "waffle-abort-command",
    packageName: "waffle",
    producer: "c-command",
    commands: ["abort-command"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/abort-guest.c"],
    note: "abort() alone linked as a Waffle command: waffle-command-cwd.o resolves abort's __waffle_abort hook, so abort ends with SIGABRT.",
  },
  {
    id: "waffle-libc-fork-s2q",
    packageName: "waffle",
    producer: "c-command",
    commands: ["libc-fork-s2q"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/waffle/tests/fixtures/libc-fork-s2q.c",
      "packages/waffle/tests/fixtures/libc-fixture.h",
    ],
    note: "Opt-in C fork() profile S2q matrix fixture linked with waffle-command-cwd.o, waffle-process.o, and waffle-fork.o.",
  },
  {
    id: "waffle-libc-fork-start-command",
    packageName: "waffle",
    producer: "c-command",
    commands: ["libc-fork-start-command"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/waffle/tests/fixtures/libc-fork-start-command.c",
      "packages/waffle/tests/fixtures/libc-fixture.h",
    ],
    note: "Git start_command-shaped E2E fork fixture linked with waffle-command-cwd.o, waffle-process.o, waffle-locks.o, and waffle-fork.o.",
  },
  {
    id: "waffle-libc-sockets",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["libc-sockets", "libc-udp", "libc-udp-egress"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/waffle/tests/fixtures/libc-sockets.c",
      "packages/waffle/tests/fixtures/libc-udp.c",
      "packages/waffle/tests/fixtures/libc-udp-egress.c",
    ],
    note: "Compiled C POSIX stream and datagram socket suites, and the external UDP egress client, linked with waffle-command-cwd.o, waffle-process.o, and waffle-sockets.o.",
  },
  {
    id: "waffle-s1b-signal-dispatch",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["s1b-signal-dispatch"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/s1b-signal-dispatch.c"],
    note: "Compiled C S1b signal dispatch, SA_RESTART, sigsuspend/pause, and sigsetjmp/siglongjmp parity fixture linked with waffle-command-cwd.o, waffle-process.o, and waffle-sockets.o.",
  },
  {
    id: "waffle-s2a-sigchld-waitid",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["s2a-sigchld-waitid"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/s2a-sigchld-waitid.c"],
    note: "Compiled C S2a SIGCHLD, zero-window auto-reap, startup receipt, and canonical waitid parity fixture linked with waffle-command-cwd.o and waffle-process.o.",
  },
  {
    id: "waffle-s2b-sigpipe",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["s2b-sigpipe"],
    buildRoute: "packages/waffle/tests/fork-libc-tooling.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/s2b-sigpipe.c"],
    note: "Compiled C S2b pipe and AF_UNIX socket SIGPIPE parity fixture linked with waffle-command-cwd.o, waffle-process.o, waffle-fork.o, and waffle-sockets.o.",
  },
  {
    id: "waffle-s3-timers-sleep",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["s3-timers-sleep"],
    buildRoute: "packages/waffle/tooling/test-wasi-libc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/waffle/tests/fixtures/s3-timers-sleep.c"],
    note: "Compiled C S3 ITIMER_REAL, POSIX timer_*, SI_TIMER coexistence/overruns, interruptible clock_nanosleep/nanosleep/sleep/usleep, and execv timer semantics parity fixture linked with waffle-command-cwd.o and waffle-process.o.",
  },
  {
    id: "tar-libarchive-c",
    packageName: "tar",
    producer: "c-command",
    commands: ["tar"],
    buildRoute: "packages/tar/scripts/build-tar.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/tar/patches/wasi.patch"],
    note: "Upstream libarchive 3.8.11 (bsdtar) + zlib 1.4 C command linked against patched sysroot + waffle-command-cwd.o with no per-program cwd hook.",
  },
  {
    id: "git-wasi-upstream-c",
    packageName: "git-wasi",
    producer: "c-command",
    commands: ["git"],
    buildRoute: "packages/git-wasi/scripts/build-git-wasi.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/git-wasi/scripts/build-git-wasi.ts", "packages/git-wasi/src/index.ts"],
    note: "Unmodified upstream Git 2.56.0 (NO_PTHREADS) + zlib 1.4 C command linked against patched sysroot + waffle-command-cwd.o + waffle-process.o + waffle-fork.o with Layer 3 fork-profile verification.",
  },

  // Intentional standalone stock-WASI routes, reactors, benches, and low-level fixtures
  {
    id: "waffle-reactor-cwd-control",
    packageName: "waffle",
    producer: "c-reactor",
    commands: ["reactor-cwd"],
    buildRoute: "packages/waffle/tests/fixtures/reactor-cwd-guest.c",
    status: "standalone-stock-wasi",
    admissionProfile: "patched-libc-capped",
    reason:
      "Reactor (-mexec-model=reactor, crt1-reactor.o) has no _start command entry and must not pull runtime_proc.cwd.",
  },
  {
    id: "waffle-preopen-guest",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["patched", "patched-start", "stock", "stock-start"],
    buildRoute: "packages/waffle/tests/fixtures/preopen-guest.c",
    status: "standalone-stock-wasi",
    admissionProfile: "stock-wasi-no-runtime-proc",
    reason:
      "Stock-WASI preopen discovery regression guest (16 MiB cap); runs on unmodified Wasmtime and Node WASI without runtime_proc.",
  },
  {
    id: "waffle-libc-cloexec-stock-control",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["libc-cloexec-stock"],
    buildRoute: "packages/waffle/tests/fixtures/libc-cloexec-stock.c",
    status: "standalone-stock-wasi",
    admissionProfile: "patched-libc-capped",
    reason:
      "Patched-libc control without waffle-process.o or waffle-locks.o: close-on-exec requests and advisory locks import neither runtime_proc nor runtime_fs and run on unmodified Wasmtime.",
  },
  {
    id: "waffle-libc-sockets-stock-control",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["libc-sockets-stock", "libc-sockets-gc-unused"],
    buildRoute: "packages/waffle/tests/fixtures/libc-sockets-stock.c",
    status: "standalone-stock-wasi",
    admissionProfile: "patched-libc-capped",
    reason:
      "Patched-libc socket stock and --gc-sections controls import zero runtime_net functions and run on unmodified Wasmtime.",
  },
  {
    id: "waffle-preview1-socket-guest",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["socket"],
    buildRoute: "packages/waffle/tests/fixtures/preview1-socket.c",
    status: "standalone-stock-wasi",
    admissionProfile: "patched-libc-capped",
    reason: "Preview 1 socket guest runs in standalone socket worker without runtimeProcess.",
  },
  {
    id: "waffle-abort-guest",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["abort-guest"],
    buildRoute: "packages/waffle/tests/fixtures/abort-guest.c",
    status: "standalone-stock-wasi",
    admissionProfile: "patched-libc-capped",
    reason:
      "Calls abort() without any signal call or waffle-command-cwd.o: the weak __waffle_abort hook stays unresolved, so abort traps and the guest imports nothing from runtime_proc.",
  },
  {
    id: "waffle-signal-guest",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["signal-guest"],
    buildRoute: "packages/waffle/tests/fixtures/signal-guest.c",
    status: "standalone-stock-wasi",
    admissionProfile: "patched-libc-signals",
    reason:
      "POSIX signal mask, sigaction and abort cases: linking libc's signal calls resolves abort's __waffle_abort hook and imports the kernel signal calls.",
  },
  {
    id: "waffle-command-abi-probe",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["wasi-command-guest"],
    buildRoute: "packages/waffle/tests/fixtures/wasi-command-guest.c",
    status: "standalone-stock-wasi",
    admissionProfile: "direct-abi-probe",
    reason:
      "Low-level Node command harness ABI probe that explicitly tests raw runtime_proc.cwd bounds and memory growth.",
  },
  {
    id: "waffle-vfs-benchmark-guest",
    packageName: "waffle",
    producer: "wat-bench",
    commands: ["vfs-guest"],
    buildRoute: "packages/waffle/tooling/vfs-guest.ts",
    status: "standalone-stock-wasi",
    admissionProfile: "stock-wasi-no-runtime-proc",
    reason:
      "Existing stock-WASI/P1 VFS benchmark guest keeps its intentional standalone raw-Wasm route without libc or 256 MiB program cap.",
  },
  {
    id: "waffle-gpu-fixtures",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["triangle", "scene", "async"],
    buildRoute: "packages/waffle/tooling/build-gpu-fixture.ts",
    status: "standalone-stock-wasi",
    admissionProfile: "stock-wasi-no-runtime-proc",
    reason: "Standalone compiled GPU stream fixtures link against stock SDK without runtime_proc.",
  },
  {
    id: "waffle-memory-group-fixture",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["memory-group-member"],
    buildRoute: "packages/waffle/scripts/build-memory-group-fixture.ts",
    status: "standalone-stock-wasi",
    admissionProfile: "direct-abi-probe",
    reason:
      "PIE memory-group member links with a custom explicit initializer rather than crt1-command.o and directly probes runtime_proc.cwd.",
  },
  {
    id: "waffle-c-thread-fixture",
    packageName: "waffle",
    producer: "c-fixture",
    commands: ["c-threads"],
    buildRoute: "packages/waffle/scripts/build-c-thread-fixture.ts",
    status: "standalone-stock-wasi",
    admissionProfile: "stock-wasi-no-runtime-proc",
    reason:
      "Runnable control for the current thread route, which serves only Preview 1 and thread-spawn: links the pinned Waffle threads sysroot without the startup object. Deleted with that route; see plans/thread-fixture-cutover.md.",
    startupLinkedSibling: "waffle-c-thread-cwd-probe",
  },
  {
    id: "waffle-rust-thread-fixture",
    packageName: "waffle",
    producer: "rust-fixture",
    commands: ["threads"],
    buildRoute: "packages/waffle/scripts/build-thread-fixture.ts",
    status: "standalone-stock-wasi",
    admissionProfile: "stock-wasi-no-runtime-proc",
    reason:
      "wasm32-wasip1-threads Rust fixture links Rust's bundled wasi-libc for the current thread route, which serves only Preview 1 and thread-spawn. Deleted with that route, replaced by threads-waffle; see plans/thread-fixture-cutover.md.",
  },
  {
    id: "waffle-network-wasm",
    packageName: "waffle",
    producer: "wasm-library",
    commands: ["network"],
    buildRoute: "packages/waffle/tooling/build-network.ts",
    status: "standalone-stock-wasi",
    admissionProfile: "stock-wasi-no-runtime-proc",
    reason: "Portable wasm32-unknown-unknown virtual network module has no WASI CRT.",
  },

  // Maintained C Preview 1 command producers
  {
    id: "grep-freebsd-c",
    packageName: "grep",
    producer: "c-command",
    commands: ["grep"],
    buildRoute: "packages/grep/scripts/build-grep.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/grep/patches/freebsd-grep-wasi.patch",
      "packages/grep/scripts/build-grep.ts",
      "packages/grep/src/index.ts",
    ],
    note: "FreeBSD grep links shared waffle-command-cwd.o; per-program runtime_proc.cwd/chdir startup was removed from freebsd-grep-wasi.patch.",
  },
  {
    id: "awk-onetrueawk-c",
    packageName: "awk",
    producer: "c-command",
    commands: ["awk"],
    buildRoute: "packages/awk/scripts/build-awk.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/awk/patches/wasi-unsupported-ops.patch",
      "packages/awk/scripts/build-awk.ts",
      "packages/awk/src/index.ts",
    ],
    note: "One True Awk links shared waffle-command-cwd.o; PWD chdir startup was removed from wasi-unsupported-ops.patch and native WASI checks run through tools/program-wasi-command.ts.",
  },
  {
    id: "diffutils-gnu-c",
    packageName: "diffutils",
    producer: "c-command",
    commands: ["diff", "cmp"],
    buildRoute: "packages/diffutils/scripts/build-diffutils.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/diffutils/patches/gnu-wasi.patch",
      "packages/diffutils/scripts/build-diffutils.ts",
      "packages/diffutils/src/index.ts",
    ],
    note: "GNU diff and cmp link shared waffle-command-cwd.o through build-diffutils.ts and run native WASI checks through tools/program-wasi-command.ts.",
  },
  {
    id: "python-cpython-c",
    packageName: "python",
    producer: "c-command",
    commands: ["python"],
    buildRoute: "packages/python/scripts/build-python.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/python/scripts/build-python.ts",
      "packages/python/scripts/python-source.ts",
      "packages/python/src/index.ts",
      "packages/python/src/install.ts",
    ],
    note: "Unmodified upstream CPython 3.15.2 links shared waffle-command-cwd.o and waffle-sockets.o (sockets and musl resolver over runtime_net); private PWD chdir startup patch and launcher.ts PWD override were removed, and host-runner/standalone checks run through tools/program-wasi-command.ts with ENOSYS runtime_net imports.",
  },

  // Maintained Rust Preview 1 command producers (subsequent cutover PRs dependent on this foundation)
  {
    id: "coreutils-utilities-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["cat", "head", "mkdir", "seq", "tail"],
    buildRoute: "packages/coreutils/scripts/build-utilities.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/coreutils/crates/utilities/src/stdio.rs",
      "packages/coreutils/crates/utilities/src/bin/cat.rs",
      "packages/coreutils/crates/utilities/src/bin/head.rs",
      "packages/coreutils/crates/utilities/src/bin/mkdir.rs",
      "packages/coreutils/crates/utilities/src/bin/seq.rs",
      "packages/coreutils/crates/utilities/src/bin/tail.rs",
      "packages/coreutils/crates/utilities/patches/wasi-utilities.patch",
    ],
    note: "Upstream uutils 0.13.0 cat, head, mkdir, seq and tail link waffle-command-cwd.o with no local cwd startup hook.",
  },
  {
    id: "coreutils-dd-threads-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["dd"],
    buildRoute: "packages/coreutils/scripts/build-utilities.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    target: WASI_THREADS_TARGET,
    sourceFiles: [
      "packages/coreutils/crates/utilities/src/stdio.rs",
      "packages/coreutils/crates/utilities/src/bin/dd.rs",
    ],
    note: "Unmodified upstream uutils 0.13.0 dd reports progress from a worker thread, so it links the wasm32-wasip1-threads sysroot and waffle-command-cwd.o.",
  },
  {
    id: "coreutils-file-ops-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["cp", "mv", "nl", "rm", "touch"],
    buildRoute: "packages/coreutils/scripts/build-coreutils.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/coreutils/src/bin/cp.rs",
      "packages/coreutils/src/bin/mv.rs",
      "packages/coreutils/src/bin/nl.rs",
      "packages/coreutils/src/bin/rm.rs",
      "packages/coreutils/src/bin/touch.rs",
    ],
    note: "File operations link waffle-command-cwd.o through build-family.ts; packages/coreutils/src/bin/file_operations/mod.rs was deleted.",
  },
  {
    id: "coreutils-ls-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["ls"],
    buildRoute: "packages/coreutils/scripts/build-ls.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/coreutils/src/bin/ls.rs"],
    note: "ls links waffle-command-cwd.o through build-family.ts; PWD set_current_dir startup was removed from ls.rs.",
  },
  {
    id: "coreutils-sort-uniq-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["sort", "uniq"],
    buildRoute: "packages/coreutils/scripts/build-coreutils.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/coreutils/src/bin/sort.rs", "packages/coreutils/src/bin/uniq.rs"],
    note: "sort and uniq link waffle-command-cwd.o through build-family.ts; packages/coreutils/src/sort_uniq_cwd.rs was deleted.",
  },
  {
    id: "coreutils-which-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["which"],
    buildRoute: "packages/coreutils/scripts/build-coreutils.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/coreutils/src/bin/which.rs", "packages/coreutils/src/which.rs"],
    note: "which links waffle-command-cwd.o and reads std::env::current_dir() instead of PWD.",
  },
  {
    id: "coreutils-env-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["env"],
    buildRoute: "packages/coreutils/scripts/build-coreutils.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/coreutils/src/bin/env.rs",
      "packages/coreutils/vendor/uutils-env/src/env.rs",
      "packages/coreutils/vendor/uutils-env/src/wasi_support.rs",
    ],
    note: "env links waffle-command-cwd.o with per-program runtime_proc.cwd startup removed from vendor/uutils-env while preserving explicit -C/--chdir directory changes.",
  },
  {
    id: "coreutils-checksums-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: [
      "b2sum",
      "cksum",
      "md5sum",
      "sha1sum",
      "sha224sum",
      "sha256sum",
      "sha384sum",
      "sha512sum",
      "sum",
    ],
    buildRoute: "packages/coreutils/scripts/build-checksums.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/coreutils/crates/checksums/src/bin/b2sum.rs",
      "packages/coreutils/crates/checksums/src/bin/cksum.rs",
      "packages/coreutils/crates/checksums/src/bin/md5sum.rs",
      "packages/coreutils/crates/checksums/src/bin/sha1sum.rs",
      "packages/coreutils/crates/checksums/src/bin/sha224sum.rs",
      "packages/coreutils/crates/checksums/src/bin/sha256sum.rs",
      "packages/coreutils/crates/checksums/src/bin/sha384sum.rs",
      "packages/coreutils/crates/checksums/src/bin/sha512sum.rs",
      "packages/coreutils/crates/checksums/src/bin/sum.rs",
      "packages/coreutils/crates/checksums/src/stdio.rs",
      "packages/coreutils/scripts/build-checksums.ts",
    ],
    note: "Isolated checksums crate links waffle-command-cwd.o through build-checksums.ts; packages/coreutils/crates/checksums/src/cwd.rs was deleted.",
  },
  {
    id: "coreutils-cut-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["cut"],
    buildRoute: "packages/coreutils/scripts/build-coreutils.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/coreutils/crates/cut/src/main.rs"],
    note: "cut crate links waffle-command-cwd.o through build-family.ts; PWD initialize_cwd was removed.",
  },
  {
    id: "coreutils-wc-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["wc"],
    buildRoute: "packages/coreutils/scripts/build-wc.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/coreutils/crates/wc/src/bin/wc.rs"],
    note: "wc crate links waffle-command-cwd.o through build-wc.ts/build-family.ts with scalar -simd128 retained; PWD configure_directory was removed.",
  },
  {
    id: "coreutils-date-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["date"],
    buildRoute: "packages/coreutils/scripts/build-date.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: ["packages/coreutils/crates/date/src/main.rs"],
    note: "date crate links waffle-command-cwd.o through build-date.ts/build-family.ts; PWD initialize_cwd was removed.",
  },
  {
    id: "coreutils-clear-ncurses-c",
    packageName: "coreutils",
    producer: "c-command",
    commands: ["clear"],
    buildRoute: "packages/coreutils/scripts/build-clear.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/coreutils/clear/patches/clear-wasi.patch",
      "packages/coreutils/scripts/build-clear.ts",
    ],
    note: "Upstream ncurses 6.6 clear links waffle-command-cwd.o via config.cLinkFlags and verifies commandCwd: shared.",
  },
  {
    id: "coreutils-stateless-crates-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["echo", "tr"],
    buildRoute: "packages/coreutils/scripts/build-family.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/coreutils/crates/echo/src/main.rs",
      "packages/coreutils/crates/tr/src/main.rs",
      "packages/coreutils/scripts/build-family.ts",
    ],
    note: "Admitted echo and tr crates link waffle-command-cwd.o through build-family.ts.",
  },
  {
    id: "coreutils-tee-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["tee"],
    buildRoute: "packages/coreutils/scripts/build-tee.ts",
    status: "blocked-source-draft",
    sourceFiles: ["packages/coreutils/crates/tee/src/main.rs"],
    buildRouteWiring: "shared-crt",
    limitation:
      "Unadmitted source draft outside root Cargo.toml workspace, lockfile, tools/program-locales, and @waffle-os/coreutils catalog (see packages/coreutils/docs/tee.md). Legacy PWD adapter was removed and build-tee.ts inherits shared commandCwd via build-family.ts.",
  },
  {
    id: "coreutils-sleep-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["sleep"],
    buildRoute: "packages/coreutils/scripts/build-sleep.ts",
    status: "blocked-source-draft",
    sourceFiles: ["packages/coreutils/crates/sleep/src/main.rs"],
    buildRouteWiring: "shared-crt",
    limitation:
      "Unadmitted source draft outside root Cargo.toml workspace, lockfile, tools/program-locales, and @waffle-os/coreutils catalog (see packages/coreutils/docs/sleep.md). build-sleep.ts inherits shared commandCwd via build-family.ts and sleep-oracle.ts supplies runtime_proc.cwd.",
  },
  {
    id: "coreutils-du-crate-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["du"],
    buildRoute: "packages/coreutils/scripts/build-du.ts",
    status: "blocked-source-draft",
    sourceFiles: ["packages/coreutils/crates/du/src/main.rs"],
    buildRouteWiring: "shared-crt",
    limitation:
      "Unadmitted source draft outside root Cargo.toml workspace/catalog and blocked on wasm32-wasip1 compilation: unmodified uu_du 0.13.0 requires Unix st_blocks allocated-block metadata and spawns a printing thread on single-threaded WASI (see packages/coreutils/docs/du.md). Legacy sort_uniq_cwd.rs include was removed and build-du.ts inherits shared commandCwd via build-family.ts.",
  },
  {
    id: "coreutils-df-probe-rust",
    packageName: "coreutils",
    producer: "rust-command",
    commands: ["df"],
    buildRoute: "packages/coreutils/scripts/build-df.ts",
    status: "blocked-source-draft",
    sourceFiles: [
      "packages/coreutils/crates/df/src/main.rs",
      "packages/coreutils/scripts/build-df.ts",
    ],
    buildRouteWiring: "shared-crt",
    limitation:
      "Isolated capability probe blocked on wasm32-wasip1 compilation: unmodified uu_df 0.13.0 fails with five missing platform functions (fs_usage, filesystem_from_mount, filesystem_for_path, sync, maybe_unsupported_options) until Waffle adds a filesystem-usage/mount-table ABI (see packages/coreutils/docs/df.md). build-df.ts is wired with commandCwd: true / shared.",
  },
  {
    id: "findutils-find-rust",
    packageName: "findutils",
    producer: "rust-command",
    commands: ["find"],
    buildRoute: "packages/findutils/scripts/build-find.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/findutils/src/bin/find.rs",
      "packages/findutils/scripts/build-findutils.ts",
    ],
    note: "Final-linked find command using shared waffle-command-cwd.o startup; per-program PWD chdir removed from find.rs.",
  },
  {
    id: "findutils-xargs-rust",
    packageName: "findutils",
    producer: "rust-command",
    commands: ["xargs"],
    buildRoute: "packages/findutils/scripts/build-xargs.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/findutils/src/bin/xargs.rs",
      "packages/findutils/vendor/uutils-xargs/src/lib.rs",
      "packages/findutils/vendor/uutils-xargs/wasi.patch",
      "packages/findutils/scripts/build-findutils.ts",
      "packages/findutils/tests/fixtures/xargs-child.c",
    ],
    note: "Final-linked xargs command using shared waffle-command-cwd.o startup; per-program runtime_proc.cwd bootstrap removed from uutils-xargs, xargs.rs, and xargs-child.c.",
  },
  {
    id: "sed-uutils-rust",
    packageName: "sed",
    producer: "rust-command",
    commands: ["sed"],
    buildRoute: "packages/sed/scripts/build-sed.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/sed/src/main.rs",
      "packages/sed/third-party/uutils-sed/wasi.patch",
      "packages/sed/scripts/build-sed.ts",
    ],
    note: "Final-linked sed command using shared waffle-command-cwd.o startup.",
  },
  {
    id: "ripgrep-rust",
    packageName: "ripgrep",
    producer: "rust-command",
    commands: ["rg"],
    buildRoute: "packages/ripgrep/scripts/build-rg.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    target: WASI_THREADS_TARGET,
    sourceFiles: [
      "packages/ripgrep/patches/ripgrep-wasi.patch",
      "packages/ripgrep/scripts/build-rg.ts",
    ],
    note: "Final-linked wasm32-wasip1-threads ripgrep command using shared waffle-command-cwd.o startup; per-program PWD chdir removed from ripgrep-wasi.patch.",
  },
  {
    id: "jq-upstream-c",
    packageName: "jq",
    producer: "c-command",
    commands: ["jq"],
    buildRoute: "packages/jq/scripts/build-jq.ts",
    status: "shared-crt",
    linkedAdmission: "waffle-command-cwd.o",
    sourceFiles: [
      "packages/jq/scripts/build-jq.ts",
      "packages/jq/scripts/build-config.ts",
      "packages/jq/src/index.ts",
    ],
    note: "Upstream jqlang/jq 1.8.2 C command linked against patched sysroot + waffle-command-cwd.o with zero C source patches or per-program cwd adapters.",
  },

  // Non-WASI / JS interpreter / host commands / support crates / external engines
  {
    id: "git-js-interpreter",
    packageName: "git",
    producer: "js-interpreter",
    commands: ["git"],
    buildRoute: "packages/git/src/program.ts",
    status: "non-wasi-runtime",
    reason:
      "Installed as a shebang script targeting the caller's registered JavaScript interpreter (e.g. /bin/bun); receives cwd from the interpreter's process.cwd(), not wasi-libc CRT.",
  },
  {
    id: "curl-host-command",
    packageName: "curl",
    producer: "host-command",
    commands: ["curl"],
    buildRoute: "packages/curl/src/host-command.ts",
    status: "non-wasi-runtime",
    reason: "Host JavaScript command receives context.request.cwd directly from Waffle.",
  },
  {
    id: "gh-host-command",
    packageName: "gh",
    producer: "host-command",
    commands: ["gh"],
    buildRoute: "packages/gh/src/program.ts",
    status: "non-wasi-runtime",
    reason: "Host/interpreter JavaScript command receives invocation.cwd from the runtime/host.",
  },
  {
    id: "procps-host-command",
    packageName: "procps",
    producer: "host-command",
    commands: ["ps", "pgrep", "pkill"],
    buildRoute: "packages/procps/src/command.ts",
    status: "non-wasi-runtime",
    reason: "Host JavaScript process-inspection commands; no WASI binary or CRT.",
  },
  {
    id: "base-meta-package",
    packageName: "base",
    producer: "meta-package",
    commands: [],
    buildRoute: "packages/base/package-artifacts.json",
    status: "non-wasi-runtime",
    reason: "Meta-package aggregating coreutils, grep, findutils, sed, and ripgrep.",
  },
  {
    id: "waffle-relay-daemon",
    packageName: "waffle-relay",
    producer: "native-relay",
    commands: [],
    buildRoute: "packages/waffle-relay/scripts/build-server.ts",
    status: "non-wasi-runtime",
    reason: "Native host TCP relay binary, built separately from the npm client.",
  },
  {
    id: "program-support-crate",
    packageName: "program-support",
    producer: "library-crate",
    commands: [],
    buildRoute: "packages/program-support/Cargo.toml",
    status: "non-wasi-runtime",
    reason:
      "Shared Rust library crate linked into cooperative WASI guests, not a standalone command binary.",
  },
  {
    id: "process-consumer-crate",
    packageName: "process-consumer",
    producer: "library-crate",
    commands: [],
    buildRoute: "packages/process-consumer/Cargo.toml",
    status: "non-wasi-runtime",
    reason:
      "Shared Rust process-ABI library crate linked into WASI guests, not a standalone command binary.",
  },
  {
    id: "external-third-party-engines",
    packageName: null,
    producer: "external-engine",
    commands: ["bun-wasm", "bash-web"],
    buildRoute: null,
    status: "non-wasi-runtime",
    reason:
      "Independently constrained external engines in separate repositories consume Waffle's libc scripts/patches via @waffle-os/runtime and own their language startup.",
  },
];

const FORBIDDEN_SHARED_CRT_ADAPTERS: readonly {
  readonly pattern: RegExp;
  readonly label: string;
}[] = [
  {
    pattern: /import_module\("runtime_proc"\)\s*,\s*import_name\("cwd"\)/,
    label: "per-program C runtime_proc.cwd import",
  },
  {
    pattern: /wasm_import_module\s*=\s*"runtime_proc"[\s\S]*?extern\s*"C"\s*\{[^}]*\bfn\s+cwd\b/,
    label: "per-program Rust runtime_proc.cwd import",
  },
  {
    pattern: /chdir\s*\(\s*getenv\s*\(\s*"PWD"\s*\)/,
    label: "per-program C PWD chdir adapter",
  },
  {
    pattern: /set_current_dir\s*\([^)]*PWD/,
    label: "per-program Rust PWD set_current_dir adapter",
  },
  {
    pattern: /std::env::var(?:_os)?\s*\(\s*"PWD"\s*\)[\s\S]*?set_current_dir/,
    label: "per-program Rust PWD set_current_dir adapter",
  },
];

function verifyNoForbiddenAdapters(
  root: string,
  routeId: string,
  sourceFiles: readonly string[],
  label: string,
): void {
  assert.ok(sourceFiles.length > 0, `${routeId}: ${label} route must list sourceFiles`);
  for (const relativeFile of sourceFiles) {
    const absoluteFile = resolve(root, relativeFile);
    assert.ok(existsSync(absoluteFile), `${routeId}: missing source file ${relativeFile}`);
    const source = readFileSync(absoluteFile, "utf8");
    for (const forbidden of FORBIDDEN_SHARED_CRT_ADAPTERS) {
      assert.doesNotMatch(
        source,
        forbidden.pattern,
        `${routeId} (${relativeFile}): redundant ${forbidden.label} cannot remain on a ${label} route`,
      );
    }
  }
}

function verifySharedCrtRoute(root: string, route: SharedCrtRoute): void {
  verifyNoForbiddenAdapters(root, route.id, route.sourceFiles, "shared-crt");
}

function verifyBlockedSourceDraftRoute(root: string, route: BlockedSourceDraftRoute): void {
  verifyNoForbiddenAdapters(root, route.id, route.sourceFiles, "blocked-source-draft");
  assert.ok(
    route.limitation.trim().length > 0,
    `${route.id}: blocked-source-draft route must record a concrete limitation`,
  );
}

function verifyPendingCutoverRoute(root: string, route: PendingCutoverRoute): void {
  assert.ok(
    route.legacyEvidence.length > 0,
    `${route.id}: pending-cutover route must record live legacyEvidence`,
  );
  for (const evidence of route.legacyEvidence) {
    const absoluteFile = resolve(root, evidence.file);
    assert.ok(existsSync(absoluteFile), `${route.id}: missing evidence file ${evidence.file}`);
    const source = readFileSync(absoluteFile, "utf8");
    assert.match(
      source,
      evidence.pattern,
      `${route.id} (${evidence.file}): stale inventory entry; expected ${evidence.description}`,
    );
  }
}

function verifyStartupLinkedSibling(
  route: StandaloneStockWasiRoute,
  inventory: readonly WasiCommandStartupRoute[],
): void {
  const sibling = inventory.find((entry) => entry.id === route.startupLinkedSibling);
  assert.ok(
    sibling?.status === "shared-crt" && sibling.buildRoute === route.buildRoute,
    `${route.id}: startup-linked sibling must be a shared-crt route built by ${route.buildRoute}`,
  );
}

function verifyStandaloneRoute(
  root: string,
  route: StandaloneStockWasiRoute,
  inventory: readonly WasiCommandStartupRoute[],
): void {
  if (!route.buildRoute) return;
  if (route.startupLinkedSibling !== undefined) {
    verifyStartupLinkedSibling(route, inventory);
    return;
  }
  const source = readFileSync(resolve(root, route.buildRoute), "utf8");
  assert.doesNotMatch(
    source,
    /waffle-command-cwd\.o/,
    `${route.id}: standalone stock-WASI route must not link waffle-command-cwd.o`,
  );
}

/**
 * Verify that the single startup inventory matches the live monorepo layout,
 * source files, and build routes.
 */
export function verifyWasiCommandStartupInventory(
  root: string,
  inventory: readonly WasiCommandStartupRoute[] = WASI_COMMAND_STARTUP_INVENTORY,
): void {
  const seenIds = new Set<string>();
  const coveredPackages = new Set<string>();
  for (const route of inventory) {
    assert.ok(!seenIds.has(route.id), `Duplicate startup inventory id: ${route.id}`);
    seenIds.add(route.id);
    if (route.packageName !== null) coveredPackages.add(route.packageName);
    if (route.buildRoute !== null) {
      assert.ok(
        existsSync(resolve(root, route.buildRoute)),
        `${route.id}: missing build route ${route.buildRoute}`,
      );
    }
    if (route.status === "shared-crt") verifySharedCrtRoute(root, route);
    else if (route.status === "pending-cutover") verifyPendingCutoverRoute(root, route);
    else if (route.status === "blocked-source-draft") verifyBlockedSourceDraftRoute(root, route);
    else if (route.status === "standalone-stock-wasi")
      verifyStandaloneRoute(root, route, inventory);
  }
  const actualPackages = readdirSync(resolve(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
  for (const name of actualPackages) {
    assert.ok(
      coveredPackages.has(name),
      `Workspace package packages/${name} is missing from WASI_COMMAND_STARTUP_INVENTORY`,
    );
  }
}

export interface LinkedInventoryArtifact {
  readonly routeId: string;
  readonly wasmPath: string;
  readonly filesystemAdapter?: string;
}

function verifyRouteArtifact(
  route: WasiCommandStartupRoute,
  artifact: LinkedInventoryArtifact,
  sdk?: string,
): void {
  if (route.status === "shared-crt") {
    verifyWasiGuest(artifact.wasmPath, {
      sdk,
      filesystemAdapter: artifact.filesystemAdapter,
      commandCwd: "shared",
      ...(route.target ? { target: route.target } : {}),
    });
    return;
  }
  if (route.status === "standalone-stock-wasi") {
    if (route.admissionProfile.startsWith("patched-libc-")) {
      verifyWasiGuest(artifact.wasmPath, {
        sdk,
        filesystemAdapter: artifact.filesystemAdapter,
        commandCwd: "none",
        runtimeProc: route.admissionProfile === "patched-libc-signals" ? "signals" : "none",
        runtimeNet: "none",
      });
      return;
    }
    verifyStandaloneWasiModule(artifact.wasmPath, {
      allowDirectAbiProbe: route.admissionProfile === "direct-abi-probe",
    });
    return;
  }
  if (route.status === "pending-cutover") {
    verifyWasiGuest(artifact.wasmPath, {
      sdk,
      filesystemAdapter: artifact.filesystemAdapter,
    });
    return;
  }
  if (route.status === "blocked-source-draft") {
    assert.fail(
      `${route.id}: blocked source draft cannot admit a linked Wasm artifact (${route.limitation})`,
    );
  }
  assert.fail(`${route.id}: non-wasi-runtime route cannot admit a Wasm artifact`);
}

/**
 * Verify compiled final-linked and optimized WebAssembly binaries against their
 * declared inventory admission status (`shared-crt` vs `standalone-stock-wasi`).
 */
export function verifyLinkedInventoryArtifacts(
  artifacts: readonly LinkedInventoryArtifact[],
  options: {
    readonly sdk?: string;
    readonly inventory?: readonly WasiCommandStartupRoute[];
  } = {},
): void {
  const inventory = options.inventory ?? WASI_COMMAND_STARTUP_INVENTORY;
  const byId = new Map(inventory.map((route) => [route.id, route]));
  for (const artifact of artifacts) {
    const route = byId.get(artifact.routeId);
    assert.ok(route !== undefined, `Unknown startup inventory route: ${artifact.routeId}`);
    verifyRouteArtifact(route, artifact, options.sdk);
  }
}
