import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  verifyWasiGuest,
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
} from "../../../tools/program-build-tools.ts"
import { optimizeProgram } from "../../../tools/program-optimize.ts"
import { rewriteInterrupts } from "../interrupt/rewriter.ts"
import type { OwnedResult } from "../scripts/owned-command.ts"

export interface ForkToolRunner {
  readonly repo: string
  readonly root: string
  readonly fixtures: string
  readonly sdk: string
  readonly wasmOptExecutable: string
  readonly run: (command: string[], env?: NodeJS.ProcessEnv) => Promise<void>
  readonly capture: (command: string[], cwd?: string, timeoutMs?: number) => Promise<OwnedResult>
  readonly optimizeFork: (source: string, destination: string) => Promise<void>
  readonly verifyForkArtifacts: () => Promise<void>
}

const forkVerifiedArtifacts: readonly string[] = [
  "libc-fork-s2q-O0.wasm",
  "libc-fork-s2q-O2.wasm",
  "libc-fork-s2q-Oz-lto.wasm",
  "libc-fork-s2q-O0-opt.wasm",
  "libc-fork-s2q-O2-opt.wasm",
  "libc-fork-s2q-Oz-lto-opt.wasm",
  "libc-fork-start-command.wasm",
  "libc-fork-proc.wasm",
  "libc-fork-single-opt.wasm",
  "s1b-fork-sendmsg.wasm",
  "s2b-sigpipe.wasm",
  "libc-fork-udp.wasm",
  "libc-egress.wasm",
]

export const forkCachedArtifacts = forkVerifiedArtifacts.concat([
  "libc-fork-wrapper-O2.wasm",
  "libc-fork-wrapper-Oz-lto-opt.wasm",
  "libc-fork-legacy.wasm",
  "libc-fork-bad-join.wasm",
  "libc-fork-bad-helper-boundary.wasm",
  "libc-fork-bad-eh-alloca.wasm",
])

export function optimizeForkArtifact(
  source: string,
  destination: string,
  sdk: string,
  executable: string,
): void {
  optimizeProgram(
    {
      source,
      destination,
      verify: (path) =>
        verifyWasiGuest(path, { sdk, commandCwd: "shared", forkProfile: "required" }),
    },
    { executable },
  )
}

export function verifyForkArtifactSet(root: string, sdk: string): void {
  const forkContract = { sdk, commandCwd: "shared", forkProfile: "required" } as const
  for (const file of forkVerifiedArtifacts) {
    verifyWasiGuest(join(root, file), forkContract)
  }
  assert.throws(
    () => verifyWasiGuest(join(root, "libc-fork-wrapper-O2.wasm"), forkContract),
    /allocates a post-snapshot stack frame|disconnected from any standard EH try_table caller/,
  )
  assert.throws(
    () => verifyWasiGuest(join(root, "libc-fork-wrapper-Oz-lto-opt.wasm"), forkContract),
    /allocates a post-snapshot stack frame|disconnected from any standard EH try_table caller/,
  )
  assert.throws(
    () => verifyWasiGuest(join(root, "libc-fork-legacy.wasm"), forkContract),
    /forbids legacy EH opcodes/,
  )
  assert.throws(
    () => verifyWasiGuest(join(root, "libc-fork-bad-join.wasm"), forkContract),
    /reads linear memory after fork_restore/,
  )
  assert.throws(
    () => verifyWasiGuest(join(root, "libc-fork-bad-helper-boundary.wasm"), forkContract),
    /reads linear memory after fork_restore/,
  )
  assert.throws(
    () => verifyWasiGuest(join(root, "libc-fork-bad-eh-alloca.wasm"), forkContract),
    /writes non-pre-snapshot value to __stack_pointer before fork_restore|reads linear memory through a post-snapshot stack address|reads an unnormalized __stack_pointer/,
  )
  assert.throws(
    () => verifyWasiGuest(join(root, "libc-fork-start-command.wasm"), { sdk, forkProfile: "none" }),
    /non-fork guest must not import runtime_proc\.fork_begin/,
  )
  verifyWasiGuest(join(root, "libc-cloexec-stock.wasm"), { sdk, forkProfile: "none" })
  verifyWasiGuest(join(root, "libc-posix-spawn-exec.wasm"), { sdk, forkProfile: "none" })
}

/**
 * Builds the opt-in `fork()` profile S2q matrix (-O0, -O2, -Oz -flto, with and without wasm-opt),
 * the Git `start_command`-shaped E2E guest, and proves all three SjLj guard layers.
 */
export async function buildForkFixtures(
  ctx: ForkToolRunner,
  sysroot: string,
  commandCwdObject: string,
): Promise<void> {
  const processObject = join(sysroot, "lib/wasm32-wasip1/waffle-process.o")
  const locksObject = join(sysroot, "lib/wasm32-wasip1/waffle-locks.o")
  const forkObject = join(sysroot, "lib/wasm32-wasip1/waffle-fork.o")
  assert.ok(existsSync(forkObject), `Missing fork profile object: ${forkObject}`)
  const clang = join(ctx.sdk, "bin/clang")
  const target = ["--target=wasm32-wasip1", `--sysroot=${sysroot}`]
  const strictFork = [
    "-D_WAFFLE_FORK_PROFILE",
    "-std=gnu11",
    "-Wall",
    "-Wextra",
    "-Wpedantic",
    "-Werror",
  ]
  const s2qSource = join(ctx.repo, "tests/fixtures/libc-fork-s2q.c")
  const s2qObjects = [commandCwdObject, processObject, forkObject]
  const linkMem = ["-Wl,--max-memory=268435456"]

  const buildS2qVariant = async (name: string, optFlags: readonly string[]) => {
    const out = join(ctx.root, `libc-fork-s2q-${name}.wasm`)
    const optOut = join(ctx.root, `libc-fork-s2q-${name}-opt.wasm`)
    await ctx.run(
      [clang].concat(
        target,
        strictFork,
        wasiSjljCompileFlags,
        optFlags,
        [s2qSource],
        s2qObjects,
        wasiSjljLinkFlags,
        linkMem,
        ["-o", out],
      ),
    )
    await ctx.optimizeFork(out, optOut)
  }

  await buildS2qVariant("O0", ["-O0"])
  await buildS2qVariant("O2", ["-O2"])
  await buildS2qVariant("Oz-lto", ["-Oz", "-flto"])

  for (const fixture of ["libc-fork-start-command", "libc-fork-proc"]) {
    await ctx.run(
      [clang].concat(
        target,
        strictFork,
        wasiSjljCompileFlags,
        ["-O2", join(ctx.repo, `tests/fixtures/${fixture}.c`)],
        [commandCwdObject, processObject, locksObject, forkObject],
        wasiSjljLinkFlags,
        linkMem,
        ["-o", join(ctx.root, `${fixture}.wasm`)],
      ),
    )
  }

  // Strict ISO C11 single-site fork probe: proves -std=c11 -Wpedantic -Werror cleanliness
  // and exercises Layer 3 verification when wasm-opt inlines __waffle_fork into a single caller.
  const singleSource = join(ctx.root, "fork-single.c")
  writeFileSync(
    singleSource,
    [
      "#include <unistd.h>",
      "int main(void) {",
      "  pid_t pid = fork();",
      "  if (pid == 0) _exit(7);",
      "  return pid > 0 ? 0 : 1;",
      "}",
      "",
    ].join("\n"),
  )
  const singleWasm = join(ctx.root, "libc-fork-single.wasm")
  await ctx.run(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-O2"],
      wasiSjljCompileFlags,
      [singleSource, commandCwdObject, processObject, forkObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", singleWasm],
    ),
  )
  await ctx.optimizeFork(singleWasm, join(ctx.root, "libc-fork-single-opt.wasm"))

  const forkSendmsgSource = join(ctx.repo, "tests/fixtures/s1b-fork-sendmsg.c")
  const socketsObject = join(sysroot, "lib/wasm32-wasip1/waffle-sockets.o")
  await ctx.run(
    [clang].concat(
      target,
      strictFork,
      wasiSjljCompileFlags,
      ["-O2", forkSendmsgSource],
      s2qObjects,
      [socketsObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "s1b-fork-sendmsg.wasm")],
    ),
  )

  await ctx.run(
    [clang].concat(
      target,
      strictFork,
      wasiSjljCompileFlags,
      ["-O2", join(ctx.repo, "tests/fixtures/libc-fork-udp.c")],
      s2qObjects,
      [socketsObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "libc-fork-udp.wasm")],
    ),
  )

  await ctx.run(
    [clang].concat(
      target,
      strictFork,
      wasiSjljCompileFlags,
      ["-O2", join(ctx.repo, "tests/fixtures/libc-egress.c")],
      s2qObjects,
      [socketsObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "libc-egress.wasm")],
    ),
  )

  const s2bSigpipeSource = join(ctx.repo, "tests/fixtures/s2b-sigpipe.c")
  await ctx.run(
    [clang].concat(
      target,
      strictFork,
      wasiSjljCompileFlags,
      ["-O2", s2bSigpipeSource],
      s2qObjects,
      [socketsObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "s2b-sigpipe.wasm")],
    ),
  )

  // Escaped-wrapper negative control (O2 and Oz -flto + wasm-opt): rejected statically by Layer 3
  // and also executed at runtime to prove uncaught-exception defense in depth.
  const wrapperSource = join(ctx.repo, "tests/fixtures/libc-fork-wrapper.c")
  await ctx.run(
    [clang].concat(
      target,
      strictFork,
      wasiSjljCompileFlags,
      ["-O2", wrapperSource],
      s2qObjects,
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "libc-fork-wrapper-O2.wasm")],
    ),
  )
  const wrapperLto = join(ctx.root, "libc-fork-wrapper-Oz-lto.wasm")
  await ctx.run(
    [clang].concat(
      target,
      strictFork,
      wasiSjljCompileFlags,
      ["-Oz", "-flto", wrapperSource],
      s2qObjects,
      wasiSjljLinkFlags,
      linkMem,
      ["-o", wrapperLto],
    ),
  )
  optimizeProgram(
    {
      source: wrapperLto,
      destination: join(ctx.root, "libc-fork-wrapper-Oz-lto-opt.wasm"),
      verify: (path) => verifyWasiGuest(path, { sdk: ctx.sdk, commandCwd: "shared" }),
    },
    { executable: ctx.wasmOptExecutable },
  )

  // Layer 3 negative control: compiled with legacy EH (omitting -wasm-use-legacy-eh=false).
  await ctx.run(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-O2", "-mllvm", "-wasm-enable-sjlj"],
      [singleSource, commandCwdObject, processObject, forkObject],
      ["-Wl,-mllvm,-wasm-enable-sjlj", "-lsetjmp"],
      linkMem,
      ["-o", join(ctx.root, "libc-fork-legacy.wasm")],
    ),
  )

  // Layer 3 real-binary negative controls: frame-free helpers reloading linear memory at a branch
  // join and across a helper boundary, plus an EH caller allocating a child-arm dynamic alloca.
  const badJoinSource = join(ctx.root, "fork-bad-join.c")
  writeFileSync(
    badJoinSource,
    [
      "#include <setjmp.h>",
      "#include <stdint.h>",
      "#include <unistd.h>",
      '__attribute__((import_module("runtime_proc"), import_name("fork_begin"))) extern int32_t rp_begin(void);',
      '__attribute__((import_module("runtime_proc"), import_name("fork_restore"))) extern int32_t rp_restore(void);',
      '__attribute__((import_module("runtime_proc"), import_name("fork_exit"))) extern int32_t rp_exit(int32_t);',
      "jmp_buf __waffle_fork_jb[2];",
      "int __waffle_fork_jb_free;",
      "volatile int g_bad_join = 1;",
      "__attribute__((noinline)) pid_t __waffle_fork(int landed) {",
      "  int32_t pid = landed ? rp_restore() : rp_begin();",
      "  return pid + g_bad_join;",
      "}",
      "int main(void) {",
      "  pid_t pid = fork();",
      "  if (pid == 0) return rp_exit(0);",
      "  return pid > 0 ? 0 : 1;",
      "}",
      "",
    ].join("\n"),
  )
  await ctx.run(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-O2"],
      wasiSjljCompileFlags,
      [badJoinSource, commandCwdObject, processObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "libc-fork-bad-join.wasm")],
    ),
  )

  const badHelperSource = join(ctx.root, "fork-bad-helper-boundary.c")
  writeFileSync(
    badHelperSource,
    [
      "#include <setjmp.h>",
      "#include <stdint.h>",
      "#include <unistd.h>",
      '__attribute__((import_module("runtime_proc"), import_name("fork_begin"))) extern int32_t rp_begin(void);',
      '__attribute__((import_module("runtime_proc"), import_name("fork_restore"))) extern int32_t rp_restore(void);',
      '__attribute__((import_module("runtime_proc"), import_name("fork_exit"))) extern int32_t rp_exit(int32_t);',
      "jmp_buf __waffle_fork_jb[2];",
      "int __waffle_fork_jb_free;",
      "volatile int g_bad_boundary = 1;",
      "__attribute__((noinline)) static int32_t inner_restore(void) { return rp_restore(); }",
      "__attribute__((noinline)) pid_t __waffle_fork(int landed) {",
      "  if (landed) {",
      "    int32_t pid = inner_restore();",
      "    return pid + g_bad_boundary;",
      "  }",
      "  return rp_begin();",
      "}",
      "int main(void) {",
      "  pid_t pid = fork();",
      "  if (pid == 0) return rp_exit(0);",
      "  return pid > 0 ? 0 : 1;",
      "}",
      "",
    ].join("\n"),
  )
  await ctx.run(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-O2"],
      wasiSjljCompileFlags,
      [badHelperSource, commandCwdObject, processObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "libc-fork-bad-helper-boundary.wasm")],
    ),
  )

  const badEhAllocaSource = join(ctx.root, "fork-bad-eh-alloca.c")
  writeFileSync(
    badEhAllocaSource,
    [
      "#include <unistd.h>",
      "volatile int g_alloca_size = 32;",
      "__attribute__((noinline)) static void finish_child(int *p) { if (*p == 77) _exit(0); }",
      "int main(void) {",
      "  int *saved = 0;",
      "  pid_t pid = fork();",
      "  if (pid == 0) {",
      "    int *child_buf = (int *)__builtin_alloca((size_t)g_alloca_size);",
      "    child_buf[0] = 77;",
      "    saved = child_buf;",
      "    finish_child(child_buf);",
      "  }",
      "  return saved ? *saved : 0;",
      "}",
      "",
    ].join("\n"),
  )
  await ctx.run(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-O2"],
      wasiSjljCompileFlags,
      [badEhAllocaSource, commandCwdObject, processObject, forkObject],
      wasiSjljLinkFlags,
      linkMem,
      ["-o", join(ctx.root, "libc-fork-bad-eh-alloca.wasm")],
    ),
  )

  await verifyForkCompileAndLinkGuards(
    ctx,
    clang,
    target,
    singleSource,
    commandCwdObject,
    processObject,
    forkObject,
  )
}

/** Proves Layer 1 (header guard) and Layer 2 (link guard) refuse builds without exnref SjLj + waffle-fork.o. */
async function verifyForkCompileAndLinkGuards(
  ctx: ForkToolRunner,
  clang: string,
  target: readonly string[],
  source: string,
  commandCwdObject: string,
  processObject: string,
  forkObject: string,
): Promise<void> {
  // Layer 1a: missing SjLj flags fails in <unistd.h>.
  const noSjlj = await ctx.capture(
    [clang].concat(target, [
      "-D_WAFFLE_FORK_PROFILE",
      "-O2",
      "-c",
      source,
      "-o",
      join(ctx.root, "l1a.o"),
    ]),
  )
  assert.notEqual(noSjlj.exitCode, 0, "Layer 1 must refuse compile without SjLj flags")
  assert.match(noSjlj.stderr, /Waffle fork profile requires/)

  // Layer 1b: -mexception-handling without -wasm-enable-sjlj fails in <unistd.h>.
  const ehOnly = await ctx.capture(
    [clang].concat(target, [
      "-D_WAFFLE_FORK_PROFILE",
      "-mexception-handling",
      "-O2",
      "-c",
      source,
      "-o",
      join(ctx.root, "l1b.o"),
    ]),
  )
  assert.notEqual(ehOnly.exitCode, 0, "Layer 1 must refuse -mexception-handling without SjLj")
  assert.match(ehOnly.stderr, /Waffle fork profile requires/)

  // Layer 2a: valid SjLj object linked without waffle-fork.o fails with undefined __waffle_fork.
  const noForkObj = await ctx.capture(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-O2"],
      wasiSjljCompileFlags,
      [source, commandCwdObject, processObject],
      wasiSjljLinkFlags,
      ["-o", join(ctx.root, "l2a.wasm")],
    ),
  )
  assert.notEqual(noForkObj.exitCode, 0, "Layer 2 must refuse link without waffle-fork.o")
  assert.match(noForkObj.stderr, /__waffle_fork/)

  // Layer 2b: linked with waffle-fork.o but without -lsetjmp fails with undefined __wasm_setjmp/__wasm_longjmp.
  const noSetjmpLib = await ctx.capture(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-O2"],
      wasiSjljCompileFlags,
      [source, commandCwdObject, processObject, forkObject],
      ["-o", join(ctx.root, "l2b.wasm")],
    ),
  )
  assert.notEqual(noSetjmpLib.exitCode, 0, "Layer 2 must refuse link without -lsetjmp")
  assert.match(noSetjmpLib.stderr, /__wasm_(?:setjmp|longjmp)/)

  // Layer 2c: -fwasm-exceptions without -mllvm -wasm-enable-sjlj fails link (unlowered setjmp).
  const fwasmNoSjlj = await ctx.capture(
    [clang].concat(
      target,
      ["-D_WAFFLE_FORK_PROFILE", "-fwasm-exceptions", "-O2"],
      [source, commandCwdObject, processObject, forkObject, "-lsetjmp"],
      ["-o", join(ctx.root, "l2c.wasm")],
    ),
  )
  assert.notEqual(fwasmNoSjlj.exitCode, 0, "Layer 2 must refuse -fwasm-exceptions without SjLj")
  assert.match(fwasmNoSjlj.stderr, /undefined symbol: setjmp/)

  // Layer 2d: -flto object linked without -Wl,-mllvm,-wasm-enable-sjlj fails link (unlowered setjmp).
  const ltoObj = join(ctx.root, "l2d-lto.o")
  await ctx.run(
    [clang].concat(target, ["-D_WAFFLE_FORK_PROFILE", "-Oz", "-flto", "-c"], wasiSjljCompileFlags, [
      source,
      "-o",
      ltoObj,
    ]),
  )
  const ltoNoLinkSjlj = await ctx.capture(
    [clang].concat(target, [
      "-Oz",
      "-flto",
      ltoObj,
      commandCwdObject,
      processObject,
      forkObject,
      "-lsetjmp",
      "-o",
      join(ctx.root, "l2d.wasm"),
    ]),
  )
  assert.notEqual(
    ltoNoLinkSjlj.exitCode,
    0,
    "Layer 2 must refuse -flto link without -Wl,-mllvm,-wasm-enable-sjlj",
  )
  assert.match(ltoNoLinkSjlj.stderr, /undefined symbol: setjmp/)
}

/** Layer 3 verification on both cold builds and warm fixture cache hits. */
export async function verifyForkFixtures(ctx: ForkToolRunner): Promise<void> {
  const native = join(ctx.root, "libc-fork-proc-native")
  const fixture = join(ctx.repo, "tests/fixtures/libc-fork-proc")
  await ctx.run([process.env.CC ?? "cc", "-O2", "-Wall", "-Werror", `${fixture}.c`, "-o", native])
  const result = await ctx.capture([native])
  assert.equal(result.stopped, false, result.stderr)
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.stderr, "")
  assert.equal(result.stdout, readFileSync(`${fixture}.expected`, "utf8"))
  await ctx.verifyForkArtifacts()
  for (const file of forkVerifiedArtifacts) {
    rewriteInterrupts(readFileSync(join(ctx.fixtures, file)))
  }
  assert.throws(
    () => rewriteInterrupts(readFileSync(join(ctx.fixtures, "libc-fork-legacy.wasm"))),
    /legacy EH/,
  )
}
