import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  C_THREAD_FIXTURE_IMPORTS,
  C_THREAD_FIXTURE_RECEIPT,
  cThreadCompilerEnvironment,
  cThreadInputInventory,
  cThreadDependencyPaths,
  verifiedCThreadFixture,
} from "../scripts/build-c-thread-fixture.ts"
import { assertExactImports } from "../scripts/fixture-sysroot.ts"
import { inspectCThreadFixture } from "./c-threads-fixture-inspect.ts"
import { SubprocessBudget } from "./owned-subprocess.ts"

const configuredScratch = process.env.C_THREADS_SCRATCH_ROOT
// An unset or empty variable falls back to the platform default.
const scratchRoot =
  configuredScratch === undefined || configuredScratch === "" ? tmpdir() : configuredScratch
const source = readFileSync(new URL("./fixtures/threads-c.c", import.meta.url), "utf8")

const minimalSharedMemory = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 2, 18, 1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121, 2, 3,
  17, 128, 128, 1,
])

test("the C guest keeps the pthread and live-address contract in source", () => {
  expect(source).toContain("pthread_create")
  expect(source).toContain("pthread_join")
  expect(source).toContain("_Thread_local")
  expect(source).toContain("atomic_fetch_add_explicit(&progress")
  expect(source).toContain("stack_addresses")
  expect(source).toContain("tls_addresses")
  expect(source).toContain("release_children")
})

test("receipt verification fails closed without a compiler or output", () => {
  const directory = mkdtempSync(join(scratchRoot, "c-threads-receipt-"))
  try {
    expect(() => verifiedCThreadFixture(directory)).toThrow()
    expect(readdirSync(directory)).toEqual([])
    writeFileSync(join(directory, C_THREAD_FIXTURE_RECEIPT), '{"schema":1,"sha256":"tampered"}\n')
    expect(() => verifiedCThreadFixture(directory)).toThrow("receipt digest does not match")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the exact import check names any difference from the expected list", () => {
  expect(() =>
    assertExactImports("probe", minimalSharedMemory, ["env.memory:memory"]),
  ).not.toThrow()
  expect(() => assertExactImports("probe", minimalSharedMemory, C_THREAD_FIXTURE_IMPORTS)).toThrow(
    "probe imports differ from the expected list",
  )
  expect(() => assertExactImports("probe", minimalSharedMemory, [])).toThrow("actual: env.memory")
})

test("the inspector rejects truncated Wasm and accepts the shared-memory shape", () => {
  expect(inspectCThreadFixture(minimalSharedMemory).sharedMemory).toEqual({
    minimum: 17,
    maximum: 16384,
    shared: true,
  })
  expect(inspectCThreadFixture(minimalSharedMemory).hasThreadSpawn).toBe(false)
  expect(() => inspectCThreadFixture(minimalSharedMemory.slice(0, -1))).toThrow()
})

// The nested disabled-producer discovery: 45 s.
const budget = new SubprocessBudget("c-threads-fixture.test.ts", 60_000)

test("disabled compiler tests discover without a scratch root or SDK", async () => {
  const nested = await budget
    .child("disabled discovery", 45_000)
    .run(
      [
        process.execPath,
        "test",
        fileURLToPath(new URL("../scripts/c-threads-fixture-producer.test.ts", import.meta.url)),
      ],
      {
        env: {
          ...process.env,
          C_THREADS_FIXTURE_PRODUCER_TESTS: "0",
          C_THREADS_FIXTURE_TEST_ROOT: "",
          WASI_SDK_PATH: "/missing-stock-sdk",
        },
        limitMs: 45_000,
      },
    )
  expect(nested.exitCode, nested.stderr).toBe(0)
  expect(nested.stderr).toContain("0 fail")
}, 60_000)

test("dependency parsing preserves escaped paths and compiler continuations", () => {
  expect(
    cThreadDependencyPaths(
      "fixture.o: include/a\\ b.h \\\n include/hash\\#name.h include/c\\:d.h include/price$$.h\n",
      "/sdk",
    ),
  ).toEqual([
    "/sdk/include/a b.h",
    "/sdk/include/hash#name.h",
    "/sdk/include/c:d.h",
    "/sdk/include/price$.h",
  ])
})

test("input inventory splits the wasi-sdk from the sysroot and rejects inputs outside both", () => {
  const directory = mkdtempSync(join(scratchRoot, "c-threads-inputs-"))
  try {
    const sdk = join(directory, "sdk")
    const sysroot = join(directory, "sysroot")
    mkdirSync(sdk)
    mkdirSync(sysroot)
    const internal = join(sdk, "header.h")
    const library = join(sysroot, "libc.a")
    const external = join(directory, "external.h")
    writeFileSync(internal, "stock")
    writeFileSync(library, "waffle")
    writeFileSync(external, "external")
    symlinkSync(external, join(sdk, "symlink.h"))
    const split = cThreadInputInventory(sdk, sysroot, [internal, library, internal])
    expect(split.compiler.map((file) => file.path)).toEqual(["header.h"])
    expect(split.sysroot.map((file) => file.path)).toEqual(["libc.a"])
    expect(() => cThreadInputInventory(sdk, sysroot, [external])).toThrow("outside")
    expect(() => cThreadInputInventory(sdk, sysroot, [join(sdk, "symlink.h")])).toThrow("outside")
    expect(() => cThreadInputInventory(sdk, sysroot, [join(sdk, "missing.h")])).toThrow()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("compiler environment removes external include and library overrides", () => {
  const env = cThreadCompilerEnvironment({
    CPATH: "/external",
    C_INCLUDE_PATH: "/external",
    LIBRARY_PATH: "/external",
    PATH: "/tools",
    UNRECOGNIZED_COMPILER_OVERRIDE: "/external",
  })
  expect(env.CPATH).toBeUndefined()
  expect(env.C_INCLUDE_PATH).toBeUndefined()
  expect(env.LIBRARY_PATH).toBeUndefined()
  expect(env.PATH).toBe("/tools")
  expect(env.UNRECOGNIZED_COMPILER_OVERRIDE).toBeUndefined()
})
