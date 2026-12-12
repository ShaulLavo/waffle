import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { verifyStandaloneWasiModule, verifyWasiGuest } from "./program-build-tools.ts"

const integer = (value: number): number[] => {
  const bytes: number[] = []
  do {
    const part = value & 127
    value >>>= 7
    bytes.push(part | (value ? 128 : 0))
  } while (value)
  return bytes
}
const text = (value: string) =>
  integer(value.length).concat(Array.from(new TextEncoder().encode(value)))
const section = (kind: number, body: number[]) => [kind].concat(integer(body.length), body)

// Original minimal modules for the verifier only; production artifacts are also
// inspected by every family build entrypoint. The disassembler is a controlled stand-in.
function moduleBytes(maximum: number, withNames = true, adapter = "") {
  const imports = [2].concat(
    ...["fd_prestat_get", "fd_fdstat_get"].map((name) =>
      text("wasi_snapshot_preview1").concat(text(name), [0, 0]),
    ),
  )
  const names = adapter
    ? [2].concat([0], text(`${adapter}::fd_prestat_get`), [1], text(`${adapter}::fd_fdstat_get`))
    : [3].concat(
        [0],
        text("__wasi_fd_prestat_get"),
        [1],
        text("__wasi_fd_fdstat_get"),
        [2],
        text("__wasilibc_populate_preopens"),
      )
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 0]),
      section(2, imports),
      section(3, [1, 0]),
      section(5, [1, 1, 1].concat(integer(maximum))),
      section(10, [1, 6, 0, 0x10, 0, 0x10, 1, 0x0b]),
      withNames ? section(0, text("name").concat(section(1, names))) : [],
    ),
  )
}

function fixture(
  run: (path: string, sdk: string, setDisassembly: (text: string) => void) => void,
  maximum = 4096,
) {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "wasi-verifier-test-"))
  try {
    mkdirSync(resolve(root, "bin"))
    const path = resolve(root, "guest.wasm")
    writeFileSync(path, moduleBytes(maximum))
    const tool = resolve(root, "bin/llvm-objdump")
    const setDisassembly = (text: string) => {
      writeFileSync(tool, `#!/bin/bash\nprintf '%s\\n' '${text}'\n`)
      chmodSync(tool, 0o755)
    }
    setDisassembly("  call 0\n  call 1\n")
    run(path, root, setDisassembly)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("verifier accepts scanner code containing both probes and capped memory", () => {
  fixture((path, sdk) => verifyWasiGuest(path, { sdk }))
})

test("an fdstat import alone does not prove the scanner was patched", () => {
  fixture((path, sdk, setDisassembly) => {
    setDisassembly("  call 0\n  call 11\n")
    assert.throws(
      () => verifyWasiGuest(path, { sdk }),
      /scanner does not call __wasi_fd_fdstat_get/,
    )
  })
})

test("verifier rejects final guest memory cap drift", () => {
  fixture((path, sdk) => {
    assert.throws(() => verifyWasiGuest(path, { sdk }), /guest memory cap changed/)
  }, 65536)
})

for (const [description, limits] of [
  ["uncapped", [0, 1]],
  ["512 MiB", [1, 1].concat(integer(8192))] as const,
] as const) {
  test(`verifier rejects an additional ${description} imported memory`, () => {
    fixture((path, sdk) => {
      const bytes = new Uint8Array(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(
          section(2, [1].concat(text("env"), text("extraMemory"), [2], limits)),
          section(5, [1, 1, 1].concat(integer(4096))),
        ),
      )
      assert.ok(WebAssembly.validate(bytes), "control must be a valid Wasm module")
      writeFileSync(path, bytes)
      assert.throws(() => verifyWasiGuest(path, { sdk }), /guest memory must not be imported/)
    })
  })
}

const SHARED_CAPPED_LIMITS = 3
const UNSHARED_CAPPED_LIMITS = 1

// A wasm32-wasip1-threads guest: the scanner's two probes, `wasi.thread-spawn`, one imported
// `env.memory` and a defined scanner function exported as `wasi_thread_start`.
function threadedModuleBytes(
  options: { limits?: number; maximum?: number; threadStart?: boolean } = {},
) {
  const memory = text("env").concat(
    text("memory"),
    [2, options.limits ?? SHARED_CAPPED_LIMITS, 1],
    integer(options.maximum ?? 4096),
  )
  const functions = ["fd_prestat_get", "fd_fdstat_get"].map((name) =>
    text("wasi_snapshot_preview1").concat(text(name), [0, 0]),
  )
  const spawn = text("wasi").concat(text("thread-spawn"), [0, 0])
  const imports = [4].concat(...functions, spawn, memory)
  const names = [3].concat(
    [0],
    text("__wasi_fd_prestat_get"),
    [1],
    text("__wasi_fd_fdstat_get"),
    [3],
    text("__wasilibc_populate_preopens"),
  )
  const exports = options.threadStart === false ? [] : [1].concat(text("wasi_thread_start"), [0, 3])
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 0]),
      section(2, imports),
      section(3, [1, 0]),
      exports.length ? section(7, exports) : [],
      section(10, [1, 6, 0, 0x10, 0, 0x10, 1, 0x0b]),
      section(0, text("name").concat(section(1, names))),
    ),
  )
}

test("a threads guest imports one shared capped env.memory and carries the wasi-threads ABI", () => {
  fixture((path, sdk) => {
    const target = "wasm32-wasip1-threads"
    writeFileSync(path, threadedModuleBytes())
    verifyWasiGuest(path, { sdk, target })
    assert.throws(() => verifyWasiGuest(path, { sdk }), /guest memory must not be imported/)
    writeFileSync(path, threadedModuleBytes({ maximum: 8192 }))
    assert.throws(() => verifyWasiGuest(path, { sdk, target }), /guest memory cap changed/)
    writeFileSync(path, threadedModuleBytes({ limits: UNSHARED_CAPPED_LIMITS }))
    assert.throws(
      () => verifyWasiGuest(path, { sdk, target }),
      /threaded guest memory must be shared with a maximum/,
    )
    writeFileSync(path, threadedModuleBytes({ threadStart: false }))
    assert.throws(
      () => verifyWasiGuest(path, { sdk, target }),
      /threaded guest must export wasi_thread_start/,
    )
    writeFileSync(path, moduleBytes(4096))
    assert.throws(
      () => verifyWasiGuest(path, { sdk, target }),
      /threaded guest must not define a memory/,
    )
  })
})

test("a lower threaded cap is exact and cannot raise the program ceiling", () => {
  fixture((path, sdk) => {
    const target = "wasm32-wasip1-threads"
    const threadMaximumPages = 512
    const recipe = { sdk, target, threadMaximumPages } as const
    writeFileSync(path, threadedModuleBytes({ maximum: threadMaximumPages }))
    verifyWasiGuest(path, recipe)
    assert.throws(() => verifyWasiGuest(path, { sdk, target }), /guest memory cap changed/)
    for (const maximum of [256, 4096]) {
      writeFileSync(path, threadedModuleBytes({ maximum }))
      assert.throws(() => verifyWasiGuest(path, recipe), /guest memory cap changed/)
    }
    writeFileSync(path, threadedModuleBytes({ maximum: 8192 }))
    assert.throws(
      () => verifyWasiGuest(path, { ...recipe, threadMaximumPages: 8192 }),
      /invalid threaded cap/,
    )
    writeFileSync(path, moduleBytes(4096))
    assert.throws(
      () => verifyWasiGuest(path, { sdk, threadMaximumPages }),
      /requires a threads target/,
    )
  })
})

test("deadstripped libc is accepted only when no filesystem imports remain", () => {
  fixture((path, sdk) => {
    writeFileSync(
      path,
      new Uint8Array(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(section(5, [1, 1, 1].concat(integer(4096)))),
      ),
    )
    verifyWasiGuest(path, { sdk })
    writeFileSync(path, moduleBytes(4096, false))
    assert.throws(
      () => verifyWasiGuest(path, { sdk }),
      /filesystem imports remain but libc scanner is missing/,
    )
  })
})

test("direct Rust adapter imports prove scanner omission without hiding libc", () => {
  fixture((path, sdk) => {
    const filesystemAdapter = "waffle_program_support::runtime::wasi"
    writeFileSync(path, moduleBytes(4096, true, filesystemAdapter))
    verifyWasiGuest(path, { sdk, filesystemAdapter })
    assert.throws(
      () =>
        verifyWasiGuest(path, {
          sdk,
          filesystemAdapter: "another_program::runtime::wasi",
        }),
      /filesystem imports remain but libc scanner is missing/,
    )
  })
})

function commandCwdModuleBytes(options: {
  readonly includeRuntimeCwd: boolean
  readonly exportStart?: boolean
  readonly definedNames?: readonly string[]
  readonly uncappedMemory?: boolean
  /** Further `runtime_proc` function imports, after `cwd`. */
  readonly runtimeImports?: readonly string[]
}) {
  const {
    includeRuntimeCwd,
    runtimeImports = [],
    exportStart = true,
    definedNames = [
      "_start",
      "__waffle_init_command_cwd",
      "__wasm_call_ctors",
      "__wasilibc_set_initial_cwd",
      "__main_void",
    ],
    uncappedMemory = false,
  } = options
  const importNames = (includeRuntimeCwd ? ["cwd"] : []).concat(runtimeImports)
  const imports = integer(importNames.length).concat(
    importNames.flatMap((name) => text("runtime_proc").concat(text(name), [0, 0])),
  )
  const base = importNames.length
  const nameEntries = definedNames.flatMap((name, index) =>
    integer(base + index).concat(text(name)),
  )
  const names = integer(definedNames.length).concat(nameEntries)
  const exportsSection = exportStart
    ? section(7, [1].concat(text("_start"), [0], integer(base)))
    : []
  const emptyBody = [2, 0, 0x0b]
  const memorySection = uncappedMemory
    ? section(5, [1, 0, 2])
    : section(5, [1, 1, 1].concat(integer(4096)))
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 0]),
      section(2, imports),
      section(3, integer(definedNames.length).concat(definedNames.map(() => 0))),
      memorySection,
      exportsSection,
      section(10, integer(definedNames.length).concat(definedNames.flatMap(() => emptyBody))),
      definedNames.length > 0 ? section(0, text("name").concat(section(1, names))) : [],
    ),
  )
}

test("verifier enforces shared command-cwd startup ordering and rejects stock/legacy/discard patterns", () => {
  fixture((path, sdk) => {
    const tool = resolve(sdk, "bin/llvm-objdump")
    const setBySymbol = (map: Record<string, string>) => {
      const cases = Object.entries(map)
        .map(([symbol, body]) => `  --disassemble-symbols=${symbol}) printf '%s\\n' '${body}' ;;`)
        .join("\n")
      writeFileSync(tool, `#!/bin/bash\ncase "$1" in\n${cases}\nesac\n`)
      chmodSync(tool, 0o755)
    }

    // Stock binary with no runtime_proc.cwd import and no shared setter passes "none" and fails "shared".
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: false,
        definedNames: ["_start", "__wasm_call_ctors", "__main_void"],
      }),
    )
    verifyWasiGuest(path, { sdk, commandCwd: "none" })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing runtime_proc\.cwd import/,
    )

    // Binary with runtime_proc.cwd fails "none".
    writeFileSync(path, commandCwdModuleBytes({ includeRuntimeCwd: true }))
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "none" }),
      /must not import runtime_proc\.cwd/,
    )

    // Valid shared startup: _start (1) calls __waffle_init_command_cwd (2) before
    // __wasm_call_ctors (3) and __main_void (5), and __waffle_init_command_cwd calls
    // runtime_proc.cwd (0) before __wasilibc_set_initial_cwd (4).
    setBySymbol({
      _start: "  call 2\n  call 3\n  call 5",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    })
    verifyWasiGuest(path, { sdk, commandCwd: "shared" })

    // A Waffle command that links abort must resolve its SIGABRT hook and import its calls.
    const startup = ["_start", "__waffle_init_command_cwd", "__wasm_call_ctors"]
    const commandNames = startup.concat(["__wasilibc_set_initial_cwd", "__main_void", "abort"])
    const abortCommand = (definedNames: readonly string[], runtimeImports: readonly string[]) =>
      writeFileSync(
        path,
        commandCwdModuleBytes({ includeRuntimeCwd: true, definedNames, runtimeImports }),
      )
    // Imports cwd (0), signal (1) and signal_mask (2) shift every defined function by two.
    setBySymbol({
      _start: "  call 4\n  call 5\n  call 7",
      __waffle_init_command_cwd: "  call 0\n  call 6",
    })
    abortCommand(commandNames.concat(["__waffle_abort"]), ["signal", "signal_mask"])
    verifyWasiGuest(path, { sdk, commandCwd: "shared" })
    abortCommand(commandNames, ["signal", "signal_mask"])
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /did not resolve abort's __waffle_abort hook/,
    )
    setBySymbol({
      _start: "  call 2\n  call 3\n  call 5",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    })
    abortCommand(commandNames.concat(["__waffle_abort"]), [])
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing runtime_proc\.signal/,
    )
    writeFileSync(path, commandCwdModuleBytes({ includeRuntimeCwd: true }))

    // Reversed order (constructors before cwd init) is rejected.
    setBySymbol({
      _start: "  call 3\n  call 2\n  call 5",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /must run before __wasm_call_ctors/,
    )

    // Reversed order (__main_void before cwd init) is rejected.
    setBySymbol({
      _start: "  call 5\n  call 2",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /must run before __main_void/,
    )

    // Weak no-op hook (does not call runtime_proc.cwd) is rejected.
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  nop",
    })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /does not call runtime_proc\.cwd/,
    )

    // Hook calling runtime_proc.cwd and discarding it without calling __wasilibc_set_initial_cwd is rejected.
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  call 0\n  drop",
    })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /does not call __wasilibc_set_initial_cwd/,
    )

    // Hook calling __wasilibc_set_initial_cwd before runtime_proc.cwd is rejected.
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  call 4\n  call 0",
    })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /must read runtime_proc\.cwd before calling __wasilibc_set_initial_cwd/,
    )

    // Hook calling runtime_proc.cwd with no __wasilibc_set_initial_cwd linked at all is rejected.
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start", "__waffle_init_command_cwd", "__wasm_call_ctors"],
      }),
    )
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  call 0\n  drop",
    })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing __wasilibc_set_initial_cwd/,
    )

    // Direct _start call to runtime_proc.cwd without __waffle_init_command_cwd is rejected (no inlined-discard bypass).
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start", "__wasm_call_ctors"],
      }),
    )
    setBySymbol({
      _start: "  call 0\n  drop\n  call 2",
    })
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing __waffle_init_command_cwd/,
    )
  })
})

test("standalone stock-WASI verifier accepts uncapped raw Wasm without runtime_proc.cwd and rejects probes", () => {
  fixture((path) => {
    // Raw stock-WASI artifact with uncapped memory and no name section passes stock route.
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: false,
        exportStart: false,
        definedNames: [],
        uncappedMemory: true,
      }),
    )
    verifyStandaloneWasiModule(path)
    assert.throws(
      () => verifyStandaloneWasiModule(path, { allowDirectAbiProbe: true }),
      /missing expected runtime_proc\.cwd import/,
    )

    // Raw artifact importing runtime_proc.cwd is rejected on stock route but accepted as direct ABI probe.
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start"],
        uncappedMemory: true,
      }),
    )
    assert.throws(() => verifyStandaloneWasiModule(path), /must not import runtime_proc\.cwd/)
    verifyStandaloneWasiModule(path, { allowDirectAbiProbe: true })

    // Any standalone artifact linking __wasilibc_set_initial_cwd is rejected.
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start", "__wasilibc_set_initial_cwd"],
        uncappedMemory: true,
      }),
    )
    assert.throws(
      () => verifyStandaloneWasiModule(path, { allowDirectAbiProbe: true }),
      /must not link shared __wasilibc_set_initial_cwd/,
    )
  })
})

test("runtime_proc verification keeps stock guests import-free and requires the signal hook", () => {
  fixture((path, sdk) => {
    const stockNames = ["_start", "__main_void", "abort"]
    const signalNames = stockNames.concat(["__waffle_abort"])
    const signalImports = ["signal"]
    const guest = (definedNames: readonly string[], runtimeImports: readonly string[] = []) =>
      writeFileSync(
        path,
        commandCwdModuleBytes({ includeRuntimeCwd: false, definedNames, runtimeImports }),
      )

    // close() keeps libc's weak no-op scanner without the real one or any prestat import.
    guest(stockNames.concat(["__wasilibc_populate_preopens"]))
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" })

    // abort without a signal call: no runtime_proc import and no hook.
    guest(stockNames)
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" })
    verifyStandaloneWasiModule(path)
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "signals" }),
      /missing runtime_proc\.signal/,
    )

    // Any runtime_proc import fails a stock guest, not just cwd.
    guest(stockNames, ["signal"])
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" }),
      /stock guest must not import runtime_proc/,
    )
    assert.throws(
      () => verifyStandaloneWasiModule(path),
      /stock guest must not import runtime_proc/,
    )

    // A linked __waffle_abort fails a stock guest even without imports.
    guest(signalNames)
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "none" }),
      /must not link __waffle_abort/,
    )

    // Signal guests need abort's signal import and the resolved hook. The mask and sigpending
    // imports are optional: abort() is RAISE then ABORT and never touches the mask.
    guest(signalNames, signalImports)
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "signals" })
    guest(signalNames, signalImports.concat(["signal_mask", "signal_pending"]))
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "signals" })
    guest(stockNames, signalImports)
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "signals" }),
      /did not resolve abort's __waffle_abort hook/,
    )
    guest(signalNames, ["signal_mask"])
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "signals" }),
      /missing runtime_proc\.signal$/m,
    )
  })
})

for (const retiredName of ["fd_filestat_get_ext", "path_filestat_get_ext"] as const) {
  test(`verifiers reject retired runtime_fs.${retiredName} in final artifacts`, () => {
    fixture((path, sdk) => {
      const bytes = new Uint8Array(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(
          section(1, [1, 0x60, 0, 0]),
          section(2, [1].concat(text("runtime_fs"), text(retiredName), [0, 0])),
          section(5, [1, 1, 1].concat(integer(4096))),
        ),
      )
      assert.ok(WebAssembly.validate(bytes), "retired-import fixture must be valid Wasm")
      writeFileSync(path, bytes)
      const pattern = new RegExp(`retired runtime_fs\\.${retiredName}`)
      assert.throws(() => verifyWasiGuest(path, { sdk }), pattern)
      assert.throws(
        () => verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" }),
        pattern,
      )
      assert.throws(() => verifyStandaloneWasiModule(path), pattern)
    })
  })
}

function wasmFunctionBody(
  locals: readonly (readonly [number, number])[],
  instrs: readonly number[],
) {
  const localBytes = integer(locals.length).concat(
    locals.flatMap(([count, type]) => integer(count).concat([type])),
  )
  const body = localBytes.concat(Array.from(instrs), [0x0b])
  return integer(body.length).concat(body)
}

function forkBinaryModule(options: {
  readonly forkImports?: readonly string[]
  readonly includeTag?: boolean
  readonly mutableGlobals?: number
  readonly spGlobalName?: string
  readonly exportedMutableGlobalName?: string
  readonly passiveData?: boolean
  readonly passiveElementFlags?: 1 | 5
  readonly activeElementFuncIndices?: readonly number[]
  readonly includeTable?: boolean
  readonly definedTypes?: readonly number[]
  readonly bodies?: readonly number[][]
  readonly funcNames?: readonly (readonly [number, string])[]
  readonly extraTypes?: readonly number[][]
  readonly forkImportTypeOverrides?: Readonly<Record<string, number>>
  readonly tagCount?: number
  readonly extraRawImports?: readonly number[][]
}) {
  const {
    forkImports = ["fork_begin", "fork_restore", "fork_exit"],
    includeTag = true,
    mutableGlobals = 1,
    spGlobalName = "__stack_pointer",
    exportedMutableGlobalName,
    passiveData = false,
    passiveElementFlags,
    activeElementFuncIndices,
    includeTable = false,
    definedTypes = [0],
    bodies = [wasmFunctionBody([], [])],
    funcNames = [],
    extraTypes = [],
    forkImportTypeOverrides = {},
    tagCount = 1,
    extraRawImports = [],
  } = options
  // Type 0: () -> ()
  // Type 1: () -> i32  (fork_begin / fork_restore)
  // Type 2: (i32) -> i32  (fork_exit / __waffle_fork)
  const types: number[][] = [
    [0x60, 0, 0],
    [0x60, 0, 1, 0x7f],
    [0x60, 1, 0x7f, 1, 0x7f],
  ].concat(extraTypes.map((entry) => Array.from(entry)))
  const importTypeOf = (name: string) =>
    forkImportTypeOverrides[name] ?? (name === "fork_exit" ? 2 : 1)
  const importEntries: number[][] = forkImports
    .map((name) => text("runtime_proc").concat(text(name), [0, importTypeOf(name)]))
    .concat(extraRawImports.map((entry) => Array.from(entry)))
  const imports = integer(importEntries.length).concat(...importEntries)
  const tableSection = includeTable ? section(4, [1, 0x70, 1, 1, 1]) : []
  const globals: number[] = []
  for (let index = 0; index < mutableGlobals; index++) {
    globals.push(0x7f, 1, 0x41, 0x80, 0x80, 0x04, 0x0b) // i32.const 65536
  }
  globals.push(0x7f, 0, 0x41, 0, 0x0b)
  const globalSection = section(6, integer(mutableGlobals + 1).concat(globals))
  const exportSection = exportedMutableGlobalName
    ? section(7, [1].concat(text(exportedMutableGlobalName), [3, 0]))
    : []
  const tagEntries: number[] = []
  for (let idx = 0; idx < tagCount; idx++) tagEntries.push(0, 0)
  const tagSection = includeTag ? section(13, integer(tagCount).concat(tagEntries)) : []
  let elementSection: number[] = []
  if (passiveElementFlags === 1) elementSection = section(9, [1, 1, 0x00, 0])
  else if (passiveElementFlags === 5) elementSection = section(9, [1, 5, 0x70, 0])
  else if (activeElementFuncIndices && activeElementFuncIndices.length > 0) {
    const funcIds = activeElementFuncIndices.flatMap((idx) => integer(idx))
    elementSection = section(
      9,
      [1, 0, 0x41, 0, 0x0b].concat(integer(activeElementFuncIndices.length), funcIds),
    )
  }
  const dataCountSection = passiveData ? section(12, [1]) : []
  const dataSection = passiveData ? section(11, [1, 1, 1, 0x41]) : []
  const nameSubsections: number[] = []
  if (funcNames.length > 0) {
    const fnPayload = integer(funcNames.length).concat(
      funcNames.flatMap(([idx, name]) => integer(idx).concat(text(name))),
    )
    nameSubsections.push(1, ...integer(fnPayload.length), ...fnPayload)
  }
  if (mutableGlobals > 0 && spGlobalName !== "") {
    const globPayload = [1, 0].concat(text(spGlobalName))
    nameSubsections.push(7, ...integer(globPayload.length), ...globPayload)
  }
  const nameSection =
    nameSubsections.length > 0 ? section(0, text("name").concat(nameSubsections)) : []
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, integer(types.length).concat(...types)),
      section(2, imports),
      section(3, integer(definedTypes.length).concat(Array.from(definedTypes))),
      tableSection,
      section(5, [1, 1, 1].concat(integer(4096))),
      tagSection,
      globalSection,
      exportSection,
      elementSection,
      dataCountSection,
      section(10, integer(bodies.length).concat(...bodies)),
      dataSection,
      nameSection,
    ),
  )
}

// Helper func index 3 (__waffle_fork(i32) -> i32): frame-free, returns fork_restore() when arg != 0.
const cleanHelperBody = wasmFunctionBody(
  [],
  [
    0x20,
    0, // local.get 0
    0x04,
    0x40, // if void
    0x10,
    1, // call 1 (fork_restore)
    0x0f, // return
    0x0b, // end
    0x10,
    0, // call 0 (fork_begin)
  ],
)

// EH caller func index 4 (main() -> i32): allocates pre-snapshot frame, loops with try_table catch
// restoring pre-catch $fp, calls helper (func 3), throws on child arm (pid == 0), and legitimately
// reads the original pre-snapshot fork frame after landing.
const cleanEhCallerBody = wasmFunctionBody(
  [[2, 0x7f]], // local 0: $fp, local 1: landed
  [
    0x23,
    0,
    0x41,
    16,
    0x6b,
    0x22,
    0,
    0x24,
    0, // $fp = sp - 16; sp = $fp
    0x03,
    0x40, // loop
    0x02,
    0x40, // block (catch target)
    0x1f,
    0x40,
    1,
    0x00,
    0,
    0, // try_table (catch tag=0 label=0)
    0x20,
    1, // local.get 1 (landed)
    0x10,
    3, // call 3 (__waffle_fork)
    0x45, // i32.eqz (child arm: pid == 0)
    0x04,
    0x40, // if
    0x08,
    0, // throw tag 0 (SjLj longjmp into catch!)
    0x0b, // end if
    0x20,
    0,
    0x28,
    2,
    0, // legitimate parent-frame read: i32.load [$fp+0]
    0x20,
    0,
    0x41,
    16,
    0x6a,
    0x24,
    0, // epilogue: sp = $fp + 16
    0x0f, // return
    0x0b, // end try_table
    0x00, // unreachable
    0x0b, // end catch block
    0x20,
    0,
    0x24,
    0, // catch: restore sp = $fp
    0x41,
    1,
    0x21,
    1, // landed = 1
    0x0c,
    0, // br loop
    0x0b, // end loop
    0x41,
    0,
  ],
)

// Inlined EH landing func index 3 (main() -> i32): try_table catch reaches direct call fork_restore
// with pre-snapshot frame, real SjLj throw on child arm, and legitimate post-landing read from original frame.
const cleanInlinedBody = wasmFunctionBody(
  [[2, 0x7f]], // local 0: $fp, local 1: landed
  [
    0x23,
    0,
    0x41,
    16,
    0x6b,
    0x22,
    0,
    0x24,
    0, // $fp = sp - 16; sp = $fp
    0x03,
    0x40, // loop
    0x02,
    0x40, // block (catch target)
    0x1f,
    0x40,
    1,
    0x00,
    0,
    0, // try_table (catch tag=0 label=0)
    0x02,
    0x7f, // block (result i32)
    0x20,
    1, // local.get 1
    0x04,
    0x40, // if
    0x10,
    1, // call 1 (fork_restore)
    0x0c,
    1, // br block
    0x0b, // end if
    0x10,
    0, // call 0 (fork_begin)
    0x0b, // end block
    0x45, // i32.eqz (child arm)
    0x04,
    0x40, // if
    0x08,
    0, // throw tag 0
    0x0b, // end if
    0x20,
    0,
    0x28,
    2,
    0, // legitimate parent-frame read: i32.load [$fp+0]
    0x20,
    0,
    0x41,
    16,
    0x6a,
    0x24,
    0, // epilogue
    0x0f, // return
    0x0b, // end try_table
    0x00, // unreachable
    0x0b, // end catch block
    0x20,
    0,
    0x24,
    0, // restore sp = $fp
    0x41,
    1,
    0x21,
    1, // landed = 1
    0x0c,
    0, // br loop
    0x0b, // end loop
    0x41,
    0,
  ],
)

test("Layer 3 fork profile binary verifier validates real Wasm control flow, frame provenance, and module state", () => {
  fixture((path, sdk) => {
    const assertValidAndVerify = (bytes: Uint8Array, mode: "required" | "none") => {
      assert.ok(WebAssembly.validate(bytes), "test fixture must be a valid Wasm module")
      writeFileSync(path, bytes)
      verifyWasiGuest(path, { sdk, forkProfile: mode })
    }
    const assertValidAndReject = (bytes: Uint8Array, pattern: RegExp) => {
      assert.ok(WebAssembly.validate(bytes), "negative fixture must be a valid Wasm module")
      writeFileSync(path, bytes)
      assert.throws(() => verifyWasiGuest(path, { sdk, forkProfile: "required" }), pattern)
    }

    // 1. Positive: out-of-line frame-free helper + EH caller reading original fork frame after landing.
    const cleanOutOfLine = forkBinaryModule({
      definedTypes: [2, 1],
      bodies: [cleanHelperBody, cleanEhCallerBody],
      funcNames: [
        [3, "__waffle_fork"],
        [4, "main"],
      ],
    })
    assertValidAndVerify(cleanOutOfLine, "required")
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "none" }),
      /non-fork guest must not import runtime_proc\.fork_begin/,
    )

    // 2. Positive: inlined fork_restore inside EH caller reading original fork frame after landing.
    const cleanInlined = forkBinaryModule({
      definedTypes: [1],
      bodies: [cleanInlinedBody],
      funcNames: [[3, "main"]],
    })
    assertValidAndVerify(cleanInlined, "required")

    // 3. Negative: reload after conditional branch (br_if) fallthrough in frame-free landing helper.
    const reloadAfterBrIf = wasmFunctionBody(
      [[1, 0x7f]],
      [
        0x02,
        0x40, // block
        0x10,
        1, // call 1 (fork_restore)
        0x21,
        1, // local.set 1
        0x20,
        0,
        0x0d,
        0, // local.get 0; br_if 0 (fallthrough still reloads!)
        0x41,
        0,
        0x28,
        2,
        0,
        0x0f, // i32.const 0; i32.load; return
        0x0b, // end block
        0x20,
        1,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [reloadAfterBrIf, cleanEhCallerBody],
        funcNames: [
          [3, "bad_br_if_helper"],
          [4, "main"],
        ],
      }),
      /reads linear memory after fork_restore/,
    )

    // 4. Negative: reload at an if/end block join after fork_restore in landing helper.
    const reloadAtBlockJoin = wasmFunctionBody(
      [],
      [
        0x20,
        0, // local.get 0
        0x04,
        0x7f, // if (result i32)
        0x10,
        1, // call 1 (fork_restore)
        0x05, // else
        0x10,
        0, // call 0 (fork_begin)
        0x0b, // end if -> join!
        0x1a, // drop
        0x41,
        0,
        0x28,
        2,
        0, // reload after block join
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [reloadAtBlockJoin, cleanEhCallerBody],
        funcNames: [
          [3, "bad_join_helper"],
          [4, "main"],
        ],
      }),
      /reads linear memory after fork_restore/,
    )

    // 5. Negative: reload across a helper call boundary (outer wrapper calls clean inner helper).
    const innerCleanRestore = wasmFunctionBody([], [0x10, 1]) // func 3: () -> i32 { call fork_restore }
    const outerWrapperWithFrameReload = wasmFunctionBody(
      [[1, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        1,
        0x24,
        0, // allocates frame!
        0x10,
        3, // call innerCleanRestore
        0x1a,
        0x20,
        1,
        0x28,
        2,
        0, // reloads from post-snapshot frame across helper boundary!
        0x20,
        1,
        0x41,
        16,
        0x6a,
        0x24,
        0,
      ],
    ) // func 4: (i32) -> i32
    const outerWrapperFrameFreeReload = wasmFunctionBody(
      [],
      [
        0x10,
        3, // call innerCleanRestore
        0x1a,
        0x41,
        0,
        0x28,
        2,
        0, // reloads memory across helper boundary even without SP alloc
      ],
    )
    const callerOfFunc4 = wasmFunctionBody(
      [[2, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        4, // call 4 (outer wrapper)
        0x45,
        0x04,
        0x40,
        0x08,
        0,
        0x0b, // child arm throws tag 0
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0,
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1, 2, 1],
        bodies: [innerCleanRestore, outerWrapperWithFrameReload, callerOfFunc4],
        funcNames: [
          [3, "inner_restore"],
          [4, "outer_wrapper"],
          [5, "main"],
        ],
      }),
      /allocates a post-snapshot stack frame/,
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1, 2, 1],
        bodies: [innerCleanRestore, outerWrapperFrameFreeReload, callerOfFunc4],
        funcNames: [
          [3, "inner_restore"],
          [4, "outer_wrapper"],
          [5, "main"],
        ],
      }),
      /reads linear memory after fork_restore/,
    )

    // 6. Negative: unverified helper call after fork_restore inside landing helper.
    const peekMemory = wasmFunctionBody([], [0x41, 0, 0x28, 2, 0]) // func 4: () -> i32
    const helperCallsAfterRestore = wasmFunctionBody(
      [],
      [
        0x10,
        1, // call fork_restore
        0x1a,
        0x10,
        4, // call peekMemory
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1, 1],
        bodies: [helperCallsAfterRestore, peekMemory, cleanEhCallerBody],
        funcNames: [
          [3, "bad_call_after"],
          [4, "peek"],
          [5, "main"],
        ],
      }),
      /calls an unverified function after fork_restore/,
    )

    // 7. Negative: stack allocation in a dominating block on the catch-to-restore path.
    const dominatingBlockSpAlloc = wasmFunctionBody(
      [[2, 0x7f]],
      [
        0x03,
        0x40, // loop
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0, // post-catch SP allocation in dominating block!
        0x02,
        0x40, // block (catch target)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x04,
        0x40,
        0x10,
        1, // call fork_restore
        0x0f,
        0x0b,
        0x10,
        0,
        0x45,
        0x04,
        0x40,
        0x08,
        0,
        0x0b,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0, // catch loops back above the SP allocation!
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [dominatingBlockSpAlloc],
        funcNames: [[3, "bad_dom_alloc"]],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 8. Negative: disconnected try_table (catch exits without reaching fork_restore, or lives in another function).
    const disconnectedTryTable = wasmFunctionBody(
      [],
      [
        0x02,
        0x40, // catch block: catches and immediately returns 0 without reaching call 1
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x10,
        1, // call fork_restore (unreachable from catch target!)
        0x0f,
        0x0b,
        0x0b,
        0x41,
        0,
        0x0f,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [disconnectedTryTable],
        funcNames: [[3, "disconnected_main"]],
      }),
      /disconnected from any standard EH try_table caller/,
    )
    const unrelatedTryTable = wasmFunctionBody(
      [],
      [0x02, 0x40, 0x1f, 0x40, 1, 0x00, 0, 0, 0x0b, 0x0b],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 0],
        bodies: [cleanHelperBody, unrelatedTryTable],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "unrelated_eh"],
        ],
      }),
      /disconnected from any standard EH try_table caller/,
    )

    // 9. Negative: passive element segments (flags 1 and 5).
    for (const passiveElementFlags of [1, 5] as const) {
      assertValidAndReject(
        forkBinaryModule({
          definedTypes: [2, 1],
          bodies: [cleanHelperBody, cleanEhCallerBody],
          passiveElementFlags,
        }),
        /forbids passive element segments/,
      )
    }

    // 10. Negative: passive data segment.
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, cleanEhCallerBody],
        passiveData: true,
      }),
      /forbids passive data segments/,
    )

    // 11. Negative: mutable global not named __stack_pointer (via name section or export).
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, cleanEhCallerBody],
        spGlobalName: "not_stack_pointer",
      }),
      /must be named __stack_pointer/,
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, cleanEhCallerBody],
        spGlobalName: "",
        exportedMutableGlobalName: "leaked_global",
      }),
      /must be __stack_pointer/,
    )

    // 12. Negative: extra mutable global.
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, cleanEhCallerBody],
        mutableGlobals: 2,
      }),
      /allows only __stack_pointer as a mutable global/,
    )

    // 13. Negative: table mutation instruction (table.set).
    const tableMutBody = wasmFunctionBody([], [0x41, 0, 0xd0, 0x70, 0x26, 0])
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1, 0],
        bodies: [cleanHelperBody, cleanEhCallerBody, tableMutBody],
        includeTable: true,
      }),
      /forbids mutable table instructions/,
    )

    // 14. Negative: legacy EH opcode (try/catch).
    const legacyEhBody = wasmFunctionBody([], [0x06, 0x40, 0x10, 1, 0x1a, 0x07, 0, 0x0b, 0x41, 0])
    writeFileSync(
      path,
      forkBinaryModule({
        definedTypes: [1],
        bodies: [legacyEhBody],
      }),
    )
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /forbids legacy EH opcodes/,
    )

    // 15. Negative: missing fork import and missing exception tag.
    assertValidAndReject(
      forkBinaryModule({
        forkImports: ["fork_begin", "fork_restore"],
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, cleanEhCallerBody],
      }),
      /missing runtime_proc\.fork_exit/,
    )
    writeFileSync(
      path,
      forkBinaryModule({
        includeTag: false,
        definedTypes: [0],
        bodies: [wasmFunctionBody([], [])],
      }),
    )
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /missing a Wasm exception tag/,
    )

    // 16. Positive: non-fork module passes forkProfile: "none".
    assertValidAndVerify(
      forkBinaryModule({
        forkImports: [],
        includeTag: false,
        definedTypes: [0],
        bodies: [wasmFunctionBody([], [])],
      }),
      "none",
    )

    // 17. Negative: EH caller reloads from a child-arm stack allocation after fork_restore
    //     (out-of-line helper is frame-free and catch restores the valid pre-snapshot $fp).
    const ehCallerChildFrameReload = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $fp, local 1: landed, local 2: child_sp
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $fp = sp - 16; sp = $fp
        0x03,
        0x40, // loop
        0x02,
        0x40, // block (catch target)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // try_table (catch tag=0 label=0)
        0x20,
        1, // local.get 1 (landed)
        0x10,
        3, // call 3 (__waffle_fork)
        0x45, // child arm (pid == 0)
        0x04,
        0x40, // if
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32; sp = child_sp
        0x08,
        0, // throw tag 0
        0x0b, // end if
        0x20,
        2,
        0x28,
        2,
        0, // INVALID post-restore reload through child_sp!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x0f, // return
        0x0b, // end try_table
        0x00, // unreachable
        0x0b, // end catch block
        0x20,
        0,
        0x24,
        0, // valid catch SP restore: sp = $fp
        0x41,
        1,
        0x21,
        1, // landed = 1
        0x0c,
        0, // br loop
        0x0b, // end loop
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, ehCallerChildFrameReload],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_eh_reload"],
        ],
      }),
      /reads linear memory through a post-snapshot stack address/,
    )

    // 18. Negative: inlined EH caller reloads from a child-arm stack allocation after direct fork_restore.
    const inlinedEhChildFrameReload = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $fp, local 1: landed, local 2: child_sp
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x02,
        0x7f,
        0x20,
        1,
        0x04,
        0x40,
        0x10,
        1, // call fork_restore
        0x0c,
        1,
        0x0b,
        0x10,
        0, // call fork_begin
        0x0b,
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x08,
        0, // throw tag 0
        0x0b,
        0x20,
        2,
        0x28,
        2,
        0, // INVALID post-restore reload through child_sp!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0,
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [inlinedEhChildFrameReload],
        funcNames: [[3, "bad_inlined_eh_reload"]],
      }),
      /reads linear memory through a post-snapshot stack address/,
    )

    // 19. Negative: catch restores __stack_pointer from a child-arm stack address (not pre-snapshot $fp).
    const catchRestoresChildSp = wasmFunctionBody(
      [[3, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3,
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x08,
        0,
        0x0b,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        2,
        0x24,
        0, // INVALID: restores sp from child_sp instead of pre-snapshot $fp!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, catchRestoresChildSp],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_catch_child_sp"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 20. Negative: catch restores __stack_pointer from an unproven parameter local.
    const catchRestoresParam = wasmFunctionBody(
      [[1, 0x7f]], // param 0: unproven i32, local 1: landed
      [
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3,
        0x45,
        0x04,
        0x40,
        0x08,
        0,
        0x0b,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0, // INVALID: restores sp from unproven param 0!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 2],
        bodies: [cleanHelperBody, catchRestoresParam],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_catch_param_sp"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 21. Negative: declared try_table catch label with no actual reachable throwing edge inside body.
    // Frame-free so rejection proves the declared catch label itself is not a reachable SjLj landing.
    const nonThrowingTryTable = wasmFunctionBody(
      [[1, 0x7f]],
      [
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // declared catch label, but body only calls non-throwing imports!
        0x20,
        0,
        0x04,
        0x40,
        0x10,
        1, // call fork_restore (host import; never throws)
        0x0f,
        0x0b,
        0x10,
        0, // call fork_begin (host import; never throws)
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x41,
        1,
        0x21,
        0,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [nonThrowingTryTable],
        funcNames: [[3, "dead_catch_label"]],
      }),
      /disconnected from any standard EH try_table caller/,
    )

    // 22. Negative: valid Wasm modules with wrong fork import ABI signatures or duplicate fork import.
    const helperWithArgRestore = wasmFunctionBody(
      [],
      [0x41, 0, 0x10, 1], // calls fork_restore(0) with wrong (i32)->i32 signature
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [helperWithArgRestore, cleanEhCallerBody],
        forkImportTypeOverrides: { fork_restore: 2 },
      }),
      /invalid runtime_proc\.fork_restore signature/,
    )
    const helperWithArgBegin = wasmFunctionBody(
      [],
      [0x20, 0, 0x04, 0x40, 0x10, 1, 0x0f, 0x0b, 0x41, 0, 0x10, 0], // calls fork_begin(0)
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [helperWithArgBegin, cleanEhCallerBody],
        forkImportTypeOverrides: { fork_begin: 2 },
      }),
      /invalid runtime_proc\.fork_begin signature/,
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, cleanEhCallerBody],
        forkImportTypeOverrides: { fork_exit: 1 },
      }),
      /invalid runtime_proc\.fork_exit signature/,
    )
    assertValidAndReject(
      forkBinaryModule({
        forkImports: ["fork_begin", "fork_restore", "fork_exit", "fork_restore"],
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, cleanEhCallerBody],
      }),
      /duplicate runtime_proc\.fork_restore import/,
    )
    assertValidAndReject(
      forkBinaryModule({
        forkImports: ["fork_restore", "fork_exit"],
        extraRawImports: [text("runtime_proc").concat(text("fork_begin"), [4, 0, 0])], // tag import!
        definedTypes: [1],
        bodies: [wasmFunctionBody([], [0x41, 0])],
      }),
      /runtime_proc\.fork_begin must be a function import/,
    )

    // 23. Live __stack_pointer preservation across catch, restore, and Phase B:
    //     (a) Positive: genuinely frame-free direct-throw EH caller needs no redundant SP write.
    const frameFreeDirectThrowCaller = wasmFunctionBody(
      [[1, 0x7f]], // local 0: landed
      [
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        0,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x08,
        0, // direct throw (never touched SP)
        0x0b,
        0x23,
        0,
        0x28,
        2,
        0, // safe global.get $sp load (SP still pre-snapshot!)
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x41,
        1,
        0x21,
        0, // catch: no redundant global.set 0 needed on genuinely frame-free path
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndVerify(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, frameFreeDirectThrowCaller],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "frame_free_eh_caller"],
        ],
      }),
      "required",
    )

    //     (b) Negative: catch omits __stack_pointer restore after child-arm allocation; continuation reloads via global.get $sp.
    const omittedSpRestoreChildAlloc = wasmFunctionBody(
      [[2, 0x7f]], // local 0: $fp, local 1: landed
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3,
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x24,
        0, // child lowers global $sp!
        0x08,
        0,
        0x0b,
        0x23,
        0,
        0x28,
        2,
        0, // INVALID reload via unnormalized live global.get $sp!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        // catch OMITS `local.get 0; global.set 0`!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, omittedSpRestoreChildAlloc],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_omitted_sp_restore"],
        ],
      }),
      /reads an unnormalized __stack_pointer/,
    )

    //     (c) Negative: catch omits __stack_pointer restore after throwing callee (which lowers SP and skips epilogue); post-restore continuation calls a separate callee.
    const throwingCallee = wasmFunctionBody(
      [],
      [0x23, 0, 0x41, 16, 0x6b, 0x24, 0, 0x08, 0], // lowers SP by 16 then throws tag 0!
    ) // func 4: () -> ()
    const noopCallee = wasmFunctionBody([], []) // func 5: () -> ()
    const omittedSpRestoreCalleeThrow = wasmFunctionBody(
      [[2, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x10,
        4, // call throwingCallee (clobbers SP and skips epilogue!)
        0x00, // unreachable (child never returns)
        0x0b,
        0x10,
        5, // INVALID post-restore call to separate noopCallee with unnormalized SP!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        // catch OMITS `local.get 0; global.set 0`!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 0, 0, 1],
        bodies: [cleanHelperBody, throwingCallee, noopCallee, omittedSpRestoreCalleeThrow],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "thrower"],
          [5, "noop_cont"],
          [6, "bad_callee_sp_restore"],
        ],
      }),
      /calls a function with an unnormalized __stack_pointer/,
    )
    //     (d) Negative: inlined fork_restore after throwing callee with omitted SP restore reloads directly via global.get $sp.
    const inlinedOmittedSpCalleeThrow = wasmFunctionBody(
      [[2, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x04,
        0x40,
        0x10,
        1, // call fork_restore (landed path goes straight to global.get $sp load!)
        0x1a,
        0x23,
        0,
        0x28,
        2,
        0, // INVALID reload via unnormalized live global.get $sp!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x0f,
        0x0b,
        0x10,
        0, // call fork_begin
        0x1a,
        0x10,
        3, // call throwingCallee (func 3: skips epilogue -> clobbers SP!)
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        // catch OMITS `local.get 0; global.set 0`!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [0, 1],
        bodies: [throwingCallee, inlinedOmittedSpCalleeThrow],
        funcNames: [
          [3, "thrower"],
          [4, "bad_inlined_callee_sp_reload"],
        ],
      }),
      /reads an unnormalized __stack_pointer/,
    )

    // 24. Negative: two catch arms (inner handles tag 1 cleanly, outer handles tag 0 with bad SP write) joining at one landing site.
    const twoCatchArmsJoin = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $fp, local 1: landed, local 2: child_sp
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40, // loop (depth 0 from outer catch)
        0x02,
        0x40, // outer catch block (tag 0)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // outer try_table (catch tag=0 -> outer block)
        0x02,
        0x40, // inner catch block (tag 1)
        0x1f,
        0x40,
        1,
        0x00,
        1,
        0, // inner try_table (catch tag=1 -> inner block)
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x20,
        2,
        0x04,
        0x40,
        0x08,
        1, // throws tag 1 -> inner catch (valid restore!)
        0x0b,
        0x08,
        0, // throws tag 0 -> outer catch (INVALID restore!)
        0x0b,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b, // end inner try_table
        0x00,
        0x0b, // end inner catch block
        0x20,
        0,
        0x24,
        0, // inner catch: valid sp = $fp
        0x41,
        1,
        0x21,
        1,
        0x0c,
        2, // br loop
        0x0b, // end outer try_table
        0x00,
        0x0b, // end outer catch block
        0x20,
        2,
        0x24,
        0, // outer catch: INVALID sp = child_sp!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0, // br loop
        0x0b, // end loop
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        tagCount: 2,
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, twoCatchArmsJoin],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_outer_catch_arm"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 25. Negative: post-restore exception edge transfers control to a continuation catch block that reads through child_sp.
    const postRestoreCatchReload = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $fp, local 1: landed, local 2: child_sp
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x02,
        0x40, // post-restore continuation catch block (tag 1)
        0x03,
        0x40, // SjLj fork loop
        0x02,
        0x40, // fork catch block (tag 0)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // fork try_table (catch tag=0)
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x08,
        0, // throw tag 0 -> fork catch
        0x0b,
        // Parent continuation after restore throws tag 1 caught by post-restore catch block!
        0x1f,
        0x40,
        1,
        0x00,
        1,
        3, // try_table (catch tag=1 -> outer post-restore catch block)
        0x08,
        1, // throw tag 1
        0x0b, // end post-restore try_table
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b, // end fork try_table
        0x00,
        0x0b, // end fork catch block
        0x20,
        0,
        0x24,
        0, // valid catch SP restore: sp = $fp
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0, // br loop
        0x0b, // end loop
        0x00,
        0x0b, // end post-restore catch block (ONLY reachable via post-restore exception edge!)
        0x20,
        0,
        0x24,
        0,
        0x20,
        2,
        0x28,
        2,
        0, // INVALID post-restore reload through child_sp inside catch continuation!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x0f,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        tagCount: 2,
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, postRestoreCatchReload],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_post_restore_exc_reload"],
        ],
      }),
      /reads linear memory through a post-snapshot stack address/,
    )

    // 26. Tail landing (return_call):
    //     (a) Negative: dirty-SP tail landing returns directly to caller with unnormalized SP.
    const dirtyTailLanding = wasmFunctionBody(
      [[2, 0x7f]], // local 0: $fp, local 1: landed
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x04,
        0x40,
        0x12,
        1, // return_call fork_restore (tail landing with unnormalized SP!)
        0x0b,
        0x10,
        0, // call fork_begin
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x24,
        0, // child lowers global SP!
        0x08,
        0,
        0x0b,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        // catch OMITS SP normalization before branching to return_call!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [dirtyTailLanding],
        funcNames: [[3, "bad_dirty_tail_landing"]],
      }),
      /calls a function with an unnormalized __stack_pointer/,
    )
    //     (b) Positive: epilogued tail landing at caller entry SP passes.
    const cleanTailLanding = wasmFunctionBody(
      [[2, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x04,
        0x40,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0, // epilogue restores caller entry SP (Offset(0)) before tail call
        0x12,
        1, // return_call fork_restore
        0x0b,
        0x10,
        0,
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x24,
        0,
        0x08,
        0,
        0x0b,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0, // catch normalizes SP to pre-snapshot $fp
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndVerify(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [cleanTailLanding],
        funcNames: [[3, "clean_tail_landing"]],
      }),
      "required",
    )

    // 27. Catch-arm routing edge cases:
    //     (a) Negative: first catch arm writes invalid SP then falls through into second catch arm's target.
    const chainedCatchArms = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $fp, local 1: landed, local 2: child_sp
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40, // loop
        0x02,
        0x40, // second catch target (tag 1)
        0x02,
        0x40, // first catch target (tag 0)
        0x1f,
        0x40,
        2,
        0x00,
        0,
        0,
        0x00,
        1,
        1, // try_table (catch 0 -> first, catch 1 -> second)
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x20,
        2,
        0x04,
        0x40,
        0x08,
        1, // tag 1 -> second target
        0x0b,
        0x08,
        0, // tag 0 -> first target
        0x0b,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b, // end try_table
        0x00,
        0x0b, // end first catch block (target 1)
        0x20,
        2,
        0x24,
        0, // INVALID SP write between catch target 1 and catch target 2!
        0x0b, // end second catch block (target 2; falls through from target 1!)
        0x20,
        0,
        0x24,
        0, // valid SP normalize
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0, // br loop
        0x0b, // end loop
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        tagCount: 2,
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, chainedCatchArms],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_chained_catch_arms"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    //     (b) Negative: child continuation leaves inner try_table and throws in outer try_table whose catch writes invalid SP before rejoining site.
    const outerSpanChildExit = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $fp, local 1: landed, local 2: child_sp
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40, // loop
        0x02,
        0x40, // outer catch block (tag 0)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // outer try_table (catch tag=0 -> outer block)
        0x02,
        0x40, // exit-inner block (child leaves inner try_table to throw in outer span!)
        0x02,
        0x40, // inner catch block (tag 0)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // inner try_table (catch tag=0 -> inner block)
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x20,
        2,
        0x04,
        0x40,
        0x0c,
        4, // leave inner try_table into exit-inner block (outer try_table span)!
        0x0b,
        0x08,
        0, // inner throw -> inner catch (valid)
        0x0b,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b, // end inner try_table
        0x00,
        0x0b, // end inner catch block
        0x20,
        0,
        0x24,
        0, // inner catch: valid SP = $fp
        0x41,
        1,
        0x21,
        1,
        0x0c,
        3, // br loop
        0x0b, // end exit-inner block (now in outer try_table span!)
        0x08,
        0, // throw tag 0 -> caught by OUTER catch block!
        0x0b, // end outer try_table
        0x00,
        0x0b, // end outer catch block
        0x20,
        2,
        0x24,
        0, // outer catch: INVALID SP = child_sp!
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0, // br loop
        0x0b, // end loop
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, outerSpanChildExit],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_outer_span_child_exit"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 28. Out-of-line landing helper hardening:
    //     (a) Negative: helper with internal try_table catching post-restore throw and reading memory.
    const helperPostRestoreExcReload = wasmFunctionBody(
      [[1, 0x7f]],
      [
        0x20,
        0,
        0x04,
        0x40,
        0x02,
        0x40, // internal helper catch block (tag 0)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // internal try_table
        0x10,
        1, // call fork_restore
        0x21,
        1,
        0x08,
        0, // throw tag 0 -> caught ONLY inside helper after restore!
        0x0b, // end try_table
        0x00,
        0x0b, // end catch block
        0x41,
        0,
        0x28,
        2,
        0, // INVALID post-restore memory read in helper exception continuation!
        0x0f,
        0x0b, // end if
        0x10,
        0, // call fork_begin
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [helperPostRestoreExcReload, cleanEhCallerBody],
        funcNames: [
          [3, "bad_exc_helper"],
          [4, "main"],
        ],
      }),
      /reads linear memory after fork_restore/,
    )

    //     (b) Negative: helper reads global __stack_pointer.
    const helperReadsSp = wasmFunctionBody(
      [],
      [
        0x20,
        0,
        0x04,
        0x40,
        0x10,
        1, // call fork_restore
        0x23,
        0, // INVALID: reads caller's live __stack_pointer!
        0x6a,
        0x0f,
        0x0b,
        0x10,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [helperReadsSp, cleanEhCallerBody],
        funcNames: [
          [3, "bad_sp_read_helper"],
          [4, "main"],
        ],
      }),
      /reads __stack_pointer/,
    )

    // 29. Nested inlined SjLj frame re-materialization:
    //     (a) Positive: outer catch restores pre-snapshot $f0 before re-entering inner fixed frame $f1 = sp - 16.
    const outerCatchSpByMode: Record<"restore" | "child" | "omit", readonly number[]> = {
      restore: [0x20, 0, 0x24, 0],
      child: [0x20, 3, 0x24, 0],
      omit: [],
    }
    const nestedInlinedBody = (outerCatchMode: "restore" | "child" | "omit") => {
      const outerCatchSp = outerCatchSpByMode[outerCatchMode]
      return wasmFunctionBody(
        [[4, 0x7f]], // local 0: $f0, local 1: $f1, local 2: landed, local 3: child_sp
        [
          0x23,
          0,
          0x41,
          0xe0,
          0x00,
          0x6b,
          0x22,
          0,
          0x24,
          0, // $f0 = sp - 96; sp = $f0
          0x03,
          0x40, // outer loop
          0x02,
          0x40, // outer catch block
          0x1f,
          0x40,
          1,
          0x00,
          0,
          0, // outer try_table (catch tag=0 -> outer block)
          0x23,
          0,
          0x41,
          16,
          0x6b,
          0x22,
          1,
          0x24,
          0, // inner prologue: $f1 = sp - 16; sp = $f1
          0x02,
          0x40, // inner exit block
          0x03,
          0x40, // inner loop
          0x02,
          0x40, // inner catch block
          0x1f,
          0x40,
          1,
          0x00,
          0,
          0, // inner try_table (catch tag=0 -> inner block)
          0x20,
          2, // landed
          0x10,
          3, // call __waffle_fork
          0x45,
          0x04,
          0x40,
          0x23,
          0,
          0x41,
          32,
          0x6b,
          0x22,
          3,
          0x24,
          0, // child_sp = sp - 32; sp = child_sp
          0x08,
          0, // inner throw -> inner catch
          0x0b,
          0x0c,
          3, // parent exits inner loop to inner exit block
          0x0b, // end inner try_table
          0x00,
          0x0b, // end inner catch block
          0x20,
          1,
          0x24,
          0, // inner catch restores $f1
          0x41,
          1,
          0x21,
          2, // landed = 1
          0x0c,
          0, // br inner loop
          0x0b, // end inner loop
          0x0b, // end inner exit block
          0x20,
          1,
          0x41,
          16,
          0x6a,
          0x24,
          0, // inner epilogue: sp = $f1 + 16
          0x20,
          2,
          0x04,
          0x40,
          0x23,
          0,
          0x41,
          32,
          0x6b,
          0x24,
          0, // outer thrower lowers SP before throwing
          0x08,
          0, // outer throw -> outer catch
          0x0b,
          0x20,
          0,
          0x41,
          0xe0,
          0x00,
          0x6a,
          0x24,
          0, // outer epilogue: sp = $f0 + 96
          0x41,
          0,
          0x0f,
          0x0b, // end outer try_table
          0x00,
          0x0b, // end outer catch block
        ]
          .concat(outerCatchSp)
          .concat([
            0x0c,
            0, // br outer loop
            0x0b, // end outer loop
            0x41,
            0,
          ]),
      )
    }
    assertValidAndVerify(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, nestedInlinedBody("restore")],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "clean_nested_inlined"],
        ],
      }),
      "required",
    )
    //     (b) Negative: outer catch writes child_sp instead of $f0 before re-entering inner prologue.
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, nestedInlinedBody("child")],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_nested_inlined_outer_sp"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )
    //     (c) Negative: outer catch omits SP restore, so inner prologue re-materializes from unnormalized SP.
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, nestedInlinedBody("omit")],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_nested_inlined_omit_sp"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 30. Straight-line split fork_begin/fork_restore where a child-only allocation dominates both catch and restore:
    //     (a) Negative: catch omits SP restore before tail-call fork_restore.
    const straightLineSplitBody = (epilogueSpInCatch: boolean) =>
      wasmFunctionBody(
        [[1, 0x7f]], // local 0: $fp
        [
          0x23,
          0,
          0x41,
          16,
          0x6b,
          0x22,
          0,
          0x24,
          0, // $fp = sp - 16; sp = $fp
          0x02,
          0x40, // catch block
          0x1f,
          0x40,
          1,
          0x00,
          0,
          0, // try_table (catch tag=0 -> catch block)
          0x10,
          0, // call fork_begin (snapshot taken at sp = $fp!)
          0x1a, // drop pid
          0x23,
          0,
          0x41,
          32,
          0x6b,
          0x24,
          0, // child-only prologue dominating both catch and restore!
          0x08,
          0, // throw tag 0
          0x0b, // end try_table
          0x00,
          0x0b, // end catch block
        ]
          .concat(epilogueSpInCatch ? [0x20, 0, 0x41, 16, 0x6a, 0x24, 0] : [])
          .concat([
            0x12,
            1, // return_call fork_restore
          ]),
      )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [straightLineSplitBody(false)],
        funcNames: [[3, "bad_dominating_child_alloc"]],
      }),
      /calls a function with an unnormalized __stack_pointer/,
    )
    //     (b) Positive: clean baseline explicitly epilogues SP to caller entry SP ($fp + 16) in catch before tail restore.
    assertValidAndVerify(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [straightLineSplitBody(true)],
        funcNames: [[3, "clean_dominating_child_alloc"]],
      }),
      "required",
    )

    // 31. Negative: shared catch handler outside a landing site's lexical scopes writes child_sp
    //     and reaches both landing sites while site 1 also has its own local clean catch.
    const sharedOuterHandlerBody = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $fp, local 1: flag, local 2: child_sp
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $fp = sp - 16; sp = $fp
        0x02,
        0x40, // shared outer catch block (outside both inner loops!)
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // outer try_table (catch tag=0 -> shared block)
        0x10,
        0, // call fork_begin
        0x1a,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x08,
        0, // throw tag 0 -> shared catch block!
        0x0b, // end outer try_table
        0x00,
        0x0b, // end shared catch block (outside site 1 & site 2 lexical scopes!)
        0x20,
        2,
        0x24,
        0, // INVALID: shared handler writes child_sp to SP!
        0x20,
        1,
        0x04,
        0x40,
        // Site 1 inside its own lexical loop/try_table with a local clean catch:
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x10,
        1, // site 1: call fork_restore
        0x1a,
        0x08,
        0,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0,
        0x0c,
        0,
        0x0b,
        0x05,
        // Site 2: reachable from the same shared handler
        0x12,
        1, // site 2: return_call fork_restore
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [sharedOuterHandlerBody],
        funcNames: [[3, "bad_shared_outer_handler"]],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 32. Direct exception edge targeting the fork_restore instruction itself:
    //     (a) Positive: clean frame-free direct exception entry into call fork_restore.
    const cleanDirectExcEntry = wasmFunctionBody(
      [],
      [
        0x02,
        0x40, // catch block ends immediately before call fork_restore
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0, // try_table (catch tag=0 -> call fork_restore!)
        0x10,
        0, // call fork_begin
        0x1a,
        0x08,
        0, // direct throw (no SP mutation) -> lands directly on call fork_restore!
        0x0b, // end try_table
        0x00,
        0x0b, // end catch block (target IS the next instruction: call fork_restore!)
        0x10,
        1, // call fork_restore
        0x0f, // return
      ],
    )
    assertValidAndVerify(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [cleanDirectExcEntry],
        funcNames: [[3, "clean_direct_exc_entry"]],
      }),
      "required",
    )
    //     (b) Negative: dirty direct exception entry alongside a clean normal-predecessor catch arm.
    const dirtyDirectExcEntry = wasmFunctionBody(
      [[2, 0x7f]], // local 0: $fp, local 1: flag
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $fp = sp - 16
        0x02,
        0x40, // outer catch block (ends immediately before call fork_restore -> direct edge!)
        0x02,
        0x40, // inner catch block (normal predecessor restoring $fp!)
        0x1f,
        0x40,
        2,
        0x00,
        0,
        0,
        0x00,
        1,
        1, // catch tag 0 -> inner (normal), catch tag 1 -> outer (direct!)
        0x10,
        0, // call fork_begin
        0x1a,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x24,
        0, // child allocates sp - 32!
        0x20,
        1,
        0x04,
        0x40,
        0x08,
        1, // tag 1 -> lands DIRECTLY on call fork_restore with dirty SP!
        0x0b,
        0x08,
        0, // tag 0 -> inner catch arm (restores $fp, falls into call fork_restore!)
        0x0b, // end try_table
        0x00,
        0x0b, // end inner catch block
        0x20,
        0,
        0x24,
        0, // clean normal predecessor restores SP = $fp
        0x0b, // end outer catch block (direct target IS call fork_restore!)
        0x10,
        1, // call fork_restore
        0x1a,
        0x23,
        0,
        0x28,
        2,
        0, // reads memory through live __stack_pointer (dirty on direct edge!)
        0x0f,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        tagCount: 2,
        definedTypes: [1],
        bodies: [dirtyDirectExcEntry],
        funcNames: [[3, "bad_dirty_direct_exc_entry"]],
      }),
      /reads an unnormalized __stack_pointer/,
    )

    // 33. Catch-path offset reconstruction & const-join invalidation:
    //     (a) Negative: catch writes valid-base constant offset ($f0 - 8) that never matched a saved frame.
    const unreservedOffsetCatch = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $f0, local 1: $f1, local 2: landed
      [
        0x23,
        0,
        0x41,
        0xe0,
        0x00,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $f0 = sp - 96
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        1,
        0x24,
        0, // $f1 = sp - 112 (snapshot SP!)
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        2,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x08,
        0,
        0x0b,
        0x20,
        0,
        0x41,
        0xe0,
        0x00,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x41,
        8,
        0x6b,
        0x24,
        0, // INVALID: $f0 - 8 = -104 (not in preFrameOffsets!)
        0x41,
        1,
        0x21,
        2,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, unreservedOffsetCatch],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_unreserved_offset_catch"],
        ],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )
    //     (b) Negative: catch writes outer frame $f0 (-96) instead of saved snapshot frame $f1 (-112) before tail restore.
    const wrongFrameDepthTail = wasmFunctionBody(
      [[2, 0x7f]], // local 0: $f0, local 1: $f1
      [
        0x23,
        0,
        0x41,
        0xe0,
        0x00,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $f0 = -96
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        1,
        0x24,
        0, // $f1 = -112 (snapshot SP!)
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x10,
        0, // call fork_begin (D_snap = -112)
        0x1a,
        0x08,
        0,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0, // restores $f0 (-96), NOT $f1 (-112)!
        0x12,
        1, // return_call fork_restore with wrong frame depth!
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [wrongFrameDepthTail],
        funcNames: [[3, "bad_wrong_frame_depth_tail"]],
      }),
      /calls a function with an unnormalized __stack_pointer/,
    )
    //     (c) Negative: asymmetric late predecessor invalidates operand-stack constant AFTER first i32.sub visit.
    const constJoinInvalidation = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $f0, local 1: $f1, local 2: flag
      [
        0x23,
        0,
        0x41,
        0xe0,
        0x00,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $f0 = -96
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        1,
        0x24,
        0, // $f1 = -112
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x10,
        0, // call fork_begin (D_snap = -112)
        0x1a,
        0x08,
        0,
        0x0b,
        0x00,
        0x0b,
        // Short arm reaches join & i32.sub first with const 16; padded else arm arrives later with const 32:
        0x20,
        0, // push $f0
        0x20,
        2,
        0x04,
        0x7f, // if (result i32)
        0x41,
        16, // short arm: reaches end-if, i32.sub, global.set FIRST!
        0x05, // else
        0x01,
        0x01,
        0x01,
        0x01,
        0x01,
        0x01, // nops delay else arm in FIFO queue past first downstream visit!
        0x41,
        32, // late predecessor invalidates stack const -> must requeue i32.sub!
        0x0b, // end if
        0x6b, // i32.sub ($f0 - unknown) -> PROV_POST_STACK on requeue!
        0x24,
        0, // global.set 0 -> MUST BE REJECTED!
        0x20,
        0,
        0x41,
        0xe0,
        0x00,
        0x6a,
        0x24,
        0, // epilogue
        0x12,
        1, // return_call fork_restore
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [constJoinInvalidation],
        funcNames: [[3, "bad_const_join_invalidation"]],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )
    //     (d) Negative: asymmetric late predecessor invalidates local constant (localConsts) AFTER first i32.sub visit.
    const localConstJoinInvalidation = wasmFunctionBody(
      [[4, 0x7f]], // local 0: $f0, local 1: $f1, local 2: flag, local 3: disp
      [
        0x23,
        0,
        0x41,
        0xe0,
        0x00,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $f0 = -96
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        1,
        0x24,
        0, // $f1 = -112
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x10,
        0, // call fork_begin (D_snap = -112)
        0x1a,
        0x08,
        0,
        0x0b,
        0x00,
        0x0b,
        0x20,
        2,
        0x04,
        0x40,
        0x41,
        16,
        0x21,
        3, // short arm sets local 3 = 16 and visits i32.sub FIRST!
        0x05,
        0x01,
        0x01,
        0x01,
        0x01,
        0x01,
        0x01, // nops delay else arm past first downstream visit!
        0x41,
        32,
        0x21,
        3, // late arm sets local 3 = 32 -> clears localConsts[3] & requeues!
        0x0b,
        0x20,
        0,
        0x20,
        3,
        0x6b,
        0x24,
        0, // $f0 - local 3 -> PROV_POST_STACK on requeue!
        0x20,
        0,
        0x41,
        0xe0,
        0x00,
        0x6a,
        0x24,
        0,
        0x12,
        1,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [localConstJoinInvalidation],
        funcNames: [[3, "bad_local_const_join_invalidation"]],
      }),
      /writes non-pre-snapshot value to __stack_pointer before fork_restore/,
    )

    // 34. Exit SP vs in-function landing frame, deferred normalization, and bare SP read:
    //     (a) Negative: tail landing return_call fork_restore with SP still at function's own -16 frame (no epilogue).
    const unepiloguedTailLanding = wasmFunctionBody(
      [[1, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $fp = -16
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x10,
        0, // call fork_begin
        0x1a,
        0x08,
        0,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0, // restores $fp (-16), NOT caller entry SP (0)!
        0x12,
        1, // return_call fork_restore leaks -16 frame to caller!
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [1],
        bodies: [unepiloguedTailLanding],
        funcNames: [[3, "bad_unepilogued_tail_landing"]],
      }),
      /calls a function with an unnormalized __stack_pointer/,
    )
    //     (b) Negative: ordinary call fork_restore continuation returns without epilogue (SP still at -16).
    const unepiloguedReturnBody = wasmFunctionBody(
      [[2, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $fp = -16
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x08,
        0,
        0x0b,
        0x41,
        0,
        0x0f, // INVALID: returns with SP still at -16 (missing epilogue)!
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0,
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, unepiloguedReturnBody],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_unepilogued_return"],
        ],
      }),
      /returns with an unnormalized __stack_pointer/,
    )
    //     (c) Negative: deferred normalization writes an earlier outer frame $f0 (-96) instead of live landing frame $f1 (-112).
    const wrongDeferredNormalize = wasmFunctionBody(
      [[3, 0x7f]], // local 0: $f0, local 1: $f1, local 2: landed
      [
        0x23,
        0,
        0x41,
        0xe0,
        0x00,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $f0 = -96
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        1,
        0x24,
        0, // $f1 = -112
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        2,
        0x10,
        3, // call __waffle_fork (D_snap = -112)
        0x45,
        0x04,
        0x40,
        0x20,
        1,
        0x41,
        32,
        0x6b,
        0x24,
        0, // child lowers SP from $f1 without global.get $sp
        0x08,
        0,
        0x0b,
        0x20,
        0,
        0x24,
        0, // INVALID deferred normalize: writes $f0 (-96), not $f1 (-112) or 0!
        0x10,
        4, // call noopCallee -> must reject because SP stayed unnormalized!
        0x20,
        0,
        0x41,
        0xe0,
        0x00,
        0x6a,
        0x24,
        0,
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        // catch omits SP restore
        0x41,
        1,
        0x21,
        2,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 0, 1],
        bodies: [cleanHelperBody, noopCallee, wrongDeferredNormalize],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "noop_cont"],
          [5, "bad_wrong_deferred_normalize"],
        ],
      }),
      /calls a function with an unnormalized __stack_pointer/,
    )
    //     (d) Negative: bare global.get $sp (dropped without load/call) in restored mode while SP is unnormalized.
    const bareDirtySpRead = wasmFunctionBody(
      [[2, 0x7f]],
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x20,
        0,
        0x41,
        32,
        0x6b,
        0x24,
        0, // child lowers SP from $fp without global.get $sp
        0x08,
        0,
        0x0b,
        0x23,
        0,
        0x1a, // INVALID bare global.get $sp before normalization!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0, // later epilogue does not excuse earlier dirty SP read
        0x41,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, bareDirtySpRead],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_bare_dirty_sp_read"],
        ],
      }),
      /reads an unnormalized __stack_pointer/,
    )

    // 35. Catch-path read checks and uncertain stack-address arithmetic provenance:
    //     (a) Negative: catch path reads child-frame memory BEFORE fork_restore (then restores SP cleanly).
    const catchPathChildRead = wasmFunctionBody(
      [[4, 0x7f]], // local 0: $fp, local 1: landed, local 2: child_sp, local 3: leaked_scalar
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x23,
        0,
        0x41,
        32,
        0x6b,
        0x22,
        2,
        0x24,
        0, // child_sp = sp - 32
        0x08,
        0,
        0x0b,
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x20,
        3, // returns leaked scalar read in catch
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        2,
        0x28,
        2,
        0,
        0x21,
        3, // INVALID: catch path reads linear memory via child_sp before fork_restore!
        0x20,
        0,
        0x24,
        0, // clean SP restore afterwards does not hide the catch read
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, catchPathChildRead],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_catch_child_read"],
        ],
      }),
      /fork landing path in bad_catch_child_read reads linear memory through a post-snapshot stack address/,
    )
    //     (b) Negative: child computes $fp + unknown_disp (i32.add with non-const) and continuation loads from it.
    const unknownAddDisplacementBody = wasmFunctionBody(
      [[4, 0x7f]], // local 0: $fp, local 1: landed, local 2: dyn_disp, local 3: addr
      [
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        0,
        0x24,
        0,
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        1,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x20,
        0,
        0x20,
        2,
        0x6a,
        0x21,
        3, // addr = $fp + dyn_disp (could be negative -> child frame!)
        0x08,
        0,
        0x0b,
        0x20,
        3,
        0x28,
        2,
        0, // INVALID post-restore read through uncertain child-computed stack address!
        0x20,
        0,
        0x41,
        16,
        0x6a,
        0x24,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        0,
        0x24,
        0,
        0x41,
        1,
        0x21,
        1,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, unknownAddDisplacementBody],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_unknown_add_disp"],
        ],
      }),
      /reads linear memory through a post-snapshot stack address/,
    )
    //     (c) Negative: pre joins two distinct frame bases ($f0 vs $f1 -> DynPre), child offsets it, continuation reads it.
    const joinedPreBaseOffsetBody = wasmFunctionBody(
      [[5, 0x7f]], // local 0: $f0, local 1: $f1, local 2: landed, local 3: joined_base, local 4: derived
      [
        0x23,
        0,
        0x41,
        0xe0,
        0x00,
        0x6b,
        0x22,
        0,
        0x24,
        0, // $f0 = -96
        0x23,
        0,
        0x41,
        16,
        0x6b,
        0x22,
        1,
        0x24,
        0, // $f1 = -112
        0x20,
        2,
        0x04,
        0x7f,
        0x20,
        0,
        0x05,
        0x20,
        1,
        0x0b,
        0x21,
        3, // joined_base = join($f0, $f1) = PROV_DYN_PRE
        0x03,
        0x40,
        0x02,
        0x40,
        0x1f,
        0x40,
        1,
        0x00,
        0,
        0,
        0x20,
        2,
        0x10,
        3, // call __waffle_fork
        0x45,
        0x04,
        0x40,
        0x20,
        3,
        0x41,
        4,
        0x6a,
        0x21,
        4, // child offsets uncertain DynPre base -> PROV_POST_STACK!
        0x08,
        0,
        0x0b,
        0x20,
        4,
        0x28,
        2,
        0, // INVALID read through uncertain stack address!
        0x20,
        0,
        0x41,
        0xe0,
        0x00,
        0x6a,
        0x24,
        0,
        0x0f,
        0x0b,
        0x00,
        0x0b,
        0x20,
        1,
        0x24,
        0,
        0x41,
        1,
        0x21,
        2,
        0x0c,
        0,
        0x0b,
        0x41,
        0,
      ],
    )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, joinedPreBaseOffsetBody],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_joined_pre_base_offset"],
        ],
      }),
      /reads linear memory through a post-snapshot stack address/,
    )

    // 36. Asymmetric late predecessor widening try_table entry SP before a common SP write and throwing call:
    const throwingTag1Callee = wasmFunctionBody(
      [],
      [0x23, 0, 0x41, 16, 0x6b, 0x24, 0, 0x08, 1], // lowers SP by 16 then throws tag 1
    )
    const makeAsymmetricTryEntryBody = (paddedArmLocal: number): number[] =>
      wasmFunctionBody(
        [[3, 0x7f]], // param 0: cond, local 1: $f0 (-96), local 2: $f1 (-112), local 3: landed
        [
          0x23,
          0,
          0x41,
          0xe0,
          0x00,
          0x6b,
          0x22,
          1,
          0x24,
          0, // $f0 = -96
          0x23,
          0,
          0x41,
          16,
          0x6b,
          0x22,
          2,
          0x24,
          0, // $f1 = -112
          0x02,
          0x40, // post-restore catch block (tag 1)
          0x03,
          0x40, // SjLj fork loop
          0x02,
          0x40, // fork catch block (tag 0)
          0x1f,
          0x40,
          1,
          0x00,
          0,
          0, // fork try_table (catch tag=0)
          0x20,
          3,
          0x10,
          3, // call __waffle_fork
          0x45,
          0x04,
          0x40,
          0x08,
          0, // throw tag 0 -> fork catch
          0x0b,
          // Post-restore continuation: short arm enters try_table at $f0 (-96), padded arm enters at paddedArmLocal.
          0x20,
          0, // runtime parameter cond makes both branches feasible
          0x04,
          0x40,
          0x20,
          1,
          0x24,
          0, // short arm sets sp = $f0 (-96) and visits try_table, call, and catch FIRST!
          0x05,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01,
          0x01, // 12 nops delay else arm
          0x20,
          paddedArmLocal,
          0x24,
          0, // padded arm sets sp = $f1 (-112) (conflict) or $f0 (-96) (control)
          0x0b,
          0x1f,
          0x40,
          1,
          0x00,
          1,
          3, // restored try_table (catch tag=1 -> outer post-restore catch block)
          0x20,
          2,
          0x24,
          0, // common SP write makes call's non-try state identical on both visits!
          0x10,
          4, // call throwingTag1Callee
          0x0b, // end restored try_table
          0x20,
          1,
          0x41,
          0xe0,
          0x00,
          0x6a,
          0x24,
          0, // epilogue: sp = $f0 + 96 = 0
          0x41,
          0,
          0x0f,
          0x0b, // end fork try_table
          0x00,
          0x0b, // end fork catch block
          0x20,
          2,
          0x24,
          0, // valid catch SP restore: sp = $f1
          0x41,
          1,
          0x21,
          3,
          0x0c,
          0, // br loop
          0x0b, // end loop
          0x00,
          0x0b, // end post-restore catch block (tag 1)
          0x20,
          1,
          0x24,
          0, // catch tries to normalize SP using short arm's entry SP ($f0 = -96)
          0x10,
          5, // call noopCallee: rejects when try_table entry SP widened, passes when both entered at $f0
          0x20,
          1,
          0x41,
          0xe0,
          0x00,
          0x6a,
          0x24,
          0, // epilogue: sp = $f0 + 96 = 0
          0x41,
          0,
          0x0f,
        ],
      )
    //     (a) Negative: padded arm enters try_table at $f1 (-112) -> must requeue throwing call past common SP write.
    assertValidAndReject(
      forkBinaryModule({
        tagCount: 2,
        definedTypes: [2, 0, 0, 2],
        bodies: [cleanHelperBody, throwingTag1Callee, noopCallee, makeAsymmetricTryEntryBody(2)],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "thrower_tag1"],
          [5, "noop_cont"],
          [6, "bad_asymmetric_try_entry"],
        ],
      }),
      /calls a function with an unnormalized __stack_pointer/,
    )
    //     (b) Positive control: both arms enter try_table at $f0 (-96) -> catch normalization to $f0 passes.
    assertValidAndVerify(
      forkBinaryModule({
        tagCount: 2,
        definedTypes: [2, 0, 0, 2],
        bodies: [cleanHelperBody, throwingTag1Callee, noopCallee, makeAsymmetricTryEntryBody(1)],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "thrower_tag1"],
          [5, "noop_cont"],
          [6, "clean_asymmetric_try_entry"],
        ],
      }),
      "required",
    )

    // 37. Catch-path read through an exact stack-relative address computed BEFORE fork_begin:
    //     (a) Negative: pre-snapshot local saves Offset(-48) while fork_begin snapshots at -16; catch loads from it.
    const makeCatchPreAddrBody = (catchReadInstrs: readonly number[]): number[] =>
      wasmFunctionBody(
        [[4, 0x7f]], // local 0: $fp (-16), local 1: landed, local 2: pre_below (-48), local 3: loaded
        [
          0x23,
          0,
          0x41,
          16,
          0x6b,
          0x22,
          0,
          0x24,
          0, // $fp = sp - 16 (snapOffset = -16)
          0x20,
          0,
          0x41,
          32,
          0x6b,
          0x21,
          2, // pre_below = $fp - 32 = Offset(-48) computed BEFORE fork_begin!
          0x03,
          0x40,
          0x02,
          0x40,
          0x1f,
          0x40,
          1,
          0x00,
          0,
          0,
          0x20,
          1,
          0x10,
          3, // call __waffle_fork (snapshots at -16)
          0x45,
          0x04,
          0x40,
          0x23,
          0,
          0x41,
          32,
          0x6b,
          0x24,
          0, // child allocates down to -48!
          0x08,
          0,
          0x0b,
          0x20,
          0,
          0x41,
          16,
          0x6a,
          0x24,
          0,
          0x20,
          3,
          0x0f,
          0x0b,
          0x00,
          0x0b,
        ].concat(catchReadInstrs, [
          0x20,
          0,
          0x24,
          0, // clean SP restore afterwards
          0x41,
          1,
          0x21,
          1,
          0x0c,
          0,
          0x0b,
          0x41,
          0,
        ]),
      )
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, makeCatchPreAddrBody([0x20, 2, 0x28, 2, 0, 0x21, 3])],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_catch_pre_below_snap_load"],
        ],
      }),
      /fork landing path in bad_catch_pre_below_snap_load reads linear memory through a post-snapshot stack address/,
    )
    //     (b) Negative: catch uses pre-snapshot Offset(-48) local as memory.copy source before fork_restore.
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [
          cleanHelperBody,
          makeCatchPreAddrBody([0x41, 32, 0x20, 2, 0x41, 4, 0xfc, 0x0a, 0x00, 0x00]),
        ],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "bad_catch_pre_below_snap_copy"],
        ],
      }),
      /fork landing path in bad_catch_pre_below_snap_copy copies linear memory using a post-snapshot stack address/,
    )
    //     (c) Positive control: catch loads from $fp (exact Offset(-16) ON the snapshot frame) before fork_restore.
    assertValidAndVerify(
      forkBinaryModule({
        definedTypes: [2, 1],
        bodies: [cleanHelperBody, makeCatchPreAddrBody([0x20, 0, 0x28, 2, 0, 0x21, 3])],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "clean_catch_on_snap_load"],
        ],
      }),
      "required",
    )

    // 38. Catch-path call arguments carrying a pre-snapshot joined stack address (DynPre):
    const ptrReaderCallee = wasmFunctionBody([], [0x20, 0, 0x28, 2, 0]) // (i32) -> i32: i32.load [arg0]
    const makeCatchCallArgBody = (catchCallInstrs: readonly number[]): number[] =>
      wasmFunctionBody(
        [[4, 0x7f]], // param 0: cond, local 1: $fp (-16), local 2: landed, local 3: joined_ptr, local 4: loaded
        [
          0x23,
          0,
          0x41,
          16,
          0x6b,
          0x22,
          1,
          0x24,
          0, // $fp = sp - 16 (snapOffset = -16)
          0x20,
          0,
          0x04,
          0x7f, // if (result i32)
          0x20,
          1, // $fp = Offset(-16)
          0x05,
          0x20,
          1,
          0x41,
          32,
          0x6b, // $fp - 32 = Offset(-48) (below snapshot!)
          0x0b,
          0x21,
          3, // joined_ptr = join(Offset(-16), Offset(-48)) = PROV_DYN_PRE
          0x03,
          0x40,
          0x02,
          0x40,
          0x1f,
          0x40,
          1,
          0x00,
          0,
          0,
          0x20,
          2,
          0x10,
          3, // call __waffle_fork (snapshots at -16)
          0x45,
          0x04,
          0x40,
          0x23,
          0,
          0x41,
          32,
          0x6b,
          0x24,
          0, // child allocates down to -48
          0x08,
          0,
          0x0b,
          0x20,
          1,
          0x41,
          16,
          0x6a,
          0x24,
          0,
          0x20,
          4,
          0x0f,
          0x0b,
          0x00,
          0x0b,
        ].concat(catchCallInstrs, [
          0x20,
          1,
          0x24,
          0, // clean SP restore afterwards
          0x41,
          1,
          0x21,
          2,
          0x0c,
          0,
          0x0b,
          0x41,
          0,
        ]),
      )
    //     (a) Negative: catch passes pre-snapshot joined stack address (DynPre) to a direct callee.
    assertValidAndReject(
      forkBinaryModule({
        definedTypes: [2, 2, 2],
        bodies: [
          cleanHelperBody,
          ptrReaderCallee,
          makeCatchCallArgBody([0x20, 3, 0x10, 4, 0x21, 4]),
        ],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "ptr_reader"],
          [5, "bad_catch_joined_call_arg"],
        ],
      }),
      /fork landing path in bad_catch_joined_call_arg passes a post-snapshot stack address to a callee/,
    )
    //     (b) Negative: catch passes pre-snapshot joined stack address (DynPre) to an indirect callee.
    assertValidAndReject(
      forkBinaryModule({
        includeTable: true,
        activeElementFuncIndices: [4],
        definedTypes: [2, 2, 2],
        bodies: [
          cleanHelperBody,
          ptrReaderCallee,
          makeCatchCallArgBody([0x20, 3, 0x41, 0, 0x11, 2, 0, 0x21, 4]),
        ],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "ptr_reader"],
          [5, "bad_catch_joined_indirect_arg"],
        ],
      }),
      /fork landing path in bad_catch_joined_indirect_arg passes a post-snapshot stack address to an indirect callee/,
    )
    //     (c) Positive control: catch passes exact on-snapshot frame address $fp (-16) to a direct callee.
    assertValidAndVerify(
      forkBinaryModule({
        definedTypes: [2, 2, 2],
        bodies: [
          cleanHelperBody,
          ptrReaderCallee,
          makeCatchCallArgBody([0x20, 1, 0x10, 4, 0x21, 4]),
        ],
        funcNames: [
          [3, "__waffle_fork"],
          [4, "ptr_reader"],
          [5, "clean_catch_on_snap_call_arg"],
        ],
      }),
      "required",
    )
  })
})
