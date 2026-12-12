import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { rewriteInterrupts } from "../interrupt/rewriter.ts"
import { forkProcFixtures } from "./fork-libc-tooling.ts"
import { createRuntime } from "../runtime.ts"

const fixtures = process.env.WAFFLE_LIBC_FIXTURES
const decoder = new TextDecoder()

const s2qVariants = [
  "libc-fork-s2q-O0.wasm",
  "libc-fork-s2q-O2.wasm",
  "libc-fork-s2q-Oz-lto.wasm",
  "libc-fork-s2q-O0-opt.wasm",
  "libc-fork-s2q-O2-opt.wasm",
  "libc-fork-s2q-Oz-lto-opt.wasm",
] as const

// Minimal valid Wasm module with exported memory but no _start export (precommit ENOEXEC).
const noStartWasm = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x0a, 0x01,
  0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
])

async function runForkFixture(
  fileName: string,
  args: readonly string[] = [],
  extraPrograms: Readonly<Record<string, Uint8Array>> = {},
  options: { readonly rewriteInterval?: number } = {},
) {
  const raw = new Uint8Array(readFileSync(join(fixtures!, fileName)))
  const rewrittenModule =
    options.rewriteInterval !== undefined
      ? new WebAssembly.Module(rewriteInterrupts(raw, { interval: options.rewriteInterval }))
      : undefined
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      notification: new URL("../browser/notification-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
    },
  })
  try {
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href
    runtime.registerAdapter("fork-libc", (context, service) =>
      service.launchWorker(context, {
        worker: preview1,
        request: {
          module: rewrittenModule ?? context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    )
    const path = `/${fileName}`
    await runtime.filesystem.writeFile(path, raw, { mode: 0o755 })
    runtime.registerProgram(path, { adapter: "fork-libc", source: raw })
    for (const [extraPath, extraBytes] of Object.entries(extraPrograms)) {
      await runtime.filesystem.writeFile(extraPath, extraBytes, { mode: 0o755 })
      runtime.registerProgram(extraPath, { adapter: "fork-libc", source: extraBytes })
    }
    const result = await runtime.run(path, Array.from(args), { deadlineMs: 60_000 })
    return {
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
      exit: result.exit,
    }
  } finally {
    await runtime.dispose()
  }
}

describe.skipIf(!fixtures)("wasi-libc fork profile S2q matrix & Git start_command E2E", () => {
  const s2qExpected = readFileSync(join(import.meta.dir, "fixtures/libc-fork-s2q.expected"), "utf8")
  const startCommandExpected = readFileSync(
    join(import.meta.dir, "fixtures/libc-fork-start-command.expected"),
    "utf8",
  )

  for (const variant of s2qVariants) {
    test(`S2q single-call fork() matrix passes on real Workers (${variant})`, async () => {
      const bytes = new Uint8Array(readFileSync(join(fixtures!, variant)))
      rewriteInterrupts(bytes)
      const result = await runForkFixture(variant)
      expect(result.stderr).toBe("")
      expect(result.stdout).toBe(s2qExpected)
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    }, 60_000)
  }

  test("S2q wrapper negative control traps on uncaught longjmp past expired fork frame", async () => {
    for (const variant of ["libc-fork-wrapper-O2.wasm", "libc-fork-wrapper-Oz-lto-opt.wasm"]) {
      const result = await runForkFixture(variant)
      expect(result.stdout).toBe("wrapper-child-before-exit\n")
      expect(result.stderr).toMatch(/WebAssembly\.Exception|wasm exception/i)
      expect(result.exit).toMatchObject({ kind: "exited", code: 1 })
    }
  }, 60_000)

  const badWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xff, 0xff, 0xff, 0xff])

  test("Git start_command-shaped E2E passes on real Workers including ENOEXEC retries", async () => {
    const startCommandBytes = new Uint8Array(
      readFileSync(join(fixtures!, "libc-fork-start-command.wasm")),
    )
    const result = await runForkFixture(
      "libc-fork-start-command.wasm",
      ["--enoexec-targets", "/bin/no-start", "/bin/bad-wasm"],
      {
        "/bin/no-start": noStartWasm,
        "/no-start": startCommandBytes,
        "/bin/bad-wasm": badWasm,
        "/rel-dir/rel-cmd": startCommandBytes,
      },
    )
    expect(result.stderr).toBe("")
    expect(result.stdout).toBe(startCommandExpected)
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  }, 60_000)

  test("Phase 1 fork child buffered multi-iovec sendmsg SIGPIPE lands cleanly with __waffle_signal_dispatch exported", async () => {
    const bytes = new Uint8Array(readFileSync(join(fixtures!, "s1b-fork-sendmsg.wasm")))
    rewriteInterrupts(bytes)
    const result = await runForkFixture("s1b-fork-sendmsg.wasm")
    expect(result.stderr).toBe("")
    expect(result.stdout).toBe(
      "stack-sendmsg: signaled=1 term=13\nheap-sendmsg: signaled=1 term=13\nparent-alive usr1=0\n",
    )
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  }, 60_000)

  for (const fixture of forkProcFixtures) {
    test(`${fixture} matches Linux before and after fork child exit`, async () => {
      const result = await runForkFixture(`${fixture}.wasm`)
      expect(result.stderr).toBe("")
      expect(result.stdout).toBe(
        readFileSync(join(import.meta.dir, `fixtures/${fixture}.expected`), "utf8"),
      )
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    }, 60_000)
  }

  test("a fork() child inherits a bound UDP socket's queue and port", async () => {
    const result = await runForkFixture("libc-fork-udp.wasm")
    expect(result.stderr).toBe("")
    expect(result.stdout).toBe("fork-udp: ok\n")
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  }, 60_000)

  test("S2b pipe and socket SIGPIPE fixture matches Linux oracle at default and interval-1 rewrite", async () => {
    const expected = readFileSync(join(import.meta.dir, "fixtures/s2b-sigpipe.expected"), "utf8")
    const normal = await runForkFixture("s2b-sigpipe.wasm")
    expect(normal.stderr).toBe("")
    expect(normal.stdout).toBe(expected)
    expect(normal.exit).toMatchObject({ kind: "exited", code: 0 })

    const intervalOne = await runForkFixture("s2b-sigpipe.wasm", [], {}, { rewriteInterval: 1 })
    expect(intervalOne.stderr).toBe("")
    expect(intervalOne.stdout).toBe(expected)
    expect(intervalOne.exit).toMatchObject({ kind: "exited", code: 0 })
  }, 60_000)

  test("non-fork libc builds import zero runtime_proc.fork_* symbols", () => {
    const forkImports = new Set(["fork_begin", "fork_restore", "fork_exit"])
    for (const file of [
      "libc-cloexec-stock.wasm",
      "abort-guest.wasm",
      "libc-process.wasm",
      "libc-posix-spawn-exec.wasm",
    ]) {
      const module = new WebAssembly.Module(readFileSync(join(fixtures!, file)))
      const found = WebAssembly.Module.imports(module).filter(
        (entry) => entry.module === "runtime_proc" && forkImports.has(entry.name),
      )
      expect(found, file).toEqual([])
    }
  })
})
