import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { verifyStandaloneWasiModule, verifyWasiGuest } from "./program-build-tools.ts";

const integer = (value: number): number[] => {
  const bytes: number[] = [];
  do {
    const part = value & 127;
    value >>>= 7;
    bytes.push(part | (value ? 128 : 0));
  } while (value);
  return bytes;
};
const text = (value: string) =>
  integer(value.length).concat(Array.from(new TextEncoder().encode(value)));
const section = (kind: number, body: number[]) => [kind].concat(integer(body.length), body);

// Original minimal modules for the verifier only; production artifacts are also
// inspected by every family build entrypoint. The disassembler is a controlled stand-in.
function moduleBytes(maximum: number, withNames = true, adapter = "") {
  const imports = [2].concat(
    ...["fd_prestat_get", "fd_fdstat_get"].map((name) =>
      text("wasi_snapshot_preview1").concat(text(name), [0, 0]),
    ),
  );
  const names = adapter
    ? [2].concat([0], text(`${adapter}::fd_prestat_get`), [1], text(`${adapter}::fd_fdstat_get`))
    : [3].concat(
        [0],
        text("__wasi_fd_prestat_get"),
        [1],
        text("__wasi_fd_fdstat_get"),
        [2],
        text("__wasilibc_populate_preopens"),
      );
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 0]),
      section(2, imports),
      section(3, [1, 0]),
      section(5, [1, 1, 1].concat(integer(maximum))),
      section(10, [1, 6, 0, 0x10, 0, 0x10, 1, 0x0b]),
      withNames ? section(0, text("name").concat(section(1, names))) : [],
    ),
  );
}

function fixture(
  run: (path: string, sdk: string, setDisassembly: (text: string) => void) => void,
  maximum = 4096,
) {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "wasi-verifier-test-"));
  try {
    mkdirSync(resolve(root, "bin"));
    const path = resolve(root, "guest.wasm");
    writeFileSync(path, moduleBytes(maximum));
    const tool = resolve(root, "bin/llvm-objdump");
    const setDisassembly = (text: string) => {
      writeFileSync(tool, `#!/bin/bash\nprintf '%s\\n' '${text}'\n`);
      chmodSync(tool, 0o755);
    };
    setDisassembly("  call 0\n  call 1\n");
    run(path, root, setDisassembly);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("verifier accepts scanner code containing both probes and capped memory", () => {
  fixture((path, sdk) => verifyWasiGuest(path, { sdk }));
});

test("an fdstat import alone does not prove the scanner was patched", () => {
  fixture((path, sdk, setDisassembly) => {
    setDisassembly("  call 0\n  call 11\n");
    assert.throws(
      () => verifyWasiGuest(path, { sdk }),
      /scanner does not call __wasi_fd_fdstat_get/,
    );
  });
});

test("verifier rejects final guest memory cap drift", () => {
  fixture((path, sdk) => {
    assert.throws(() => verifyWasiGuest(path, { sdk }), /guest memory cap changed/);
  }, 65536);
});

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
      );
      assert.ok(WebAssembly.validate(bytes), "control must be a valid Wasm module");
      writeFileSync(path, bytes);
      assert.throws(() => verifyWasiGuest(path, { sdk }), /guest memory must not be imported/);
    });
  });
}

test("deadstripped libc is accepted only when no filesystem imports remain", () => {
  fixture((path, sdk) => {
    writeFileSync(
      path,
      new Uint8Array(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(section(5, [1, 1, 1].concat(integer(4096)))),
      ),
    );
    verifyWasiGuest(path, { sdk });
    writeFileSync(path, moduleBytes(4096, false));
    assert.throws(
      () => verifyWasiGuest(path, { sdk }),
      /filesystem imports remain but libc scanner is missing/,
    );
  });
});

test("direct Rust adapter imports prove scanner omission without hiding libc", () => {
  fixture((path, sdk) => {
    const filesystemAdapter = "waffle_program_support::runtime::wasi";
    writeFileSync(path, moduleBytes(4096, true, filesystemAdapter));
    verifyWasiGuest(path, { sdk, filesystemAdapter });
    assert.throws(
      () =>
        verifyWasiGuest(path, {
          sdk,
          filesystemAdapter: "another_program::runtime::wasi",
        }),
      /filesystem imports remain but libc scanner is missing/,
    );
  });
});

function commandCwdModuleBytes(options: {
  readonly includeRuntimeCwd: boolean;
  readonly exportStart?: boolean;
  readonly definedNames?: readonly string[];
  readonly uncappedMemory?: boolean;
  /** Further `runtime_proc` function imports, after `cwd`. */
  readonly runtimeImports?: readonly string[];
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
  } = options;
  const importNames = (includeRuntimeCwd ? ["cwd"] : []).concat(runtimeImports);
  const imports = integer(importNames.length).concat(
    importNames.flatMap((name) => text("runtime_proc").concat(text(name), [0, 0])),
  );
  const base = importNames.length;
  const nameEntries = definedNames.flatMap((name, index) => integer(base + index).concat(text(name)));
  const names = integer(definedNames.length).concat(nameEntries);
  const exportsSection = exportStart
    ? section(7, [1].concat(text("_start"), [0], integer(base)))
    : [];
  const emptyBody = [2, 0, 0x0b];
  const memorySection = uncappedMemory
    ? section(5, [1, 0, 2])
    : section(5, [1, 1, 1].concat(integer(4096)));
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
  );
}

test("verifier enforces shared command-cwd startup ordering and rejects stock/legacy/discard patterns", () => {
  fixture((path, sdk) => {
    const tool = resolve(sdk, "bin/llvm-objdump");
    const setBySymbol = (map: Record<string, string>) => {
      const cases = Object.entries(map)
        .map(([symbol, body]) => `  --disassemble-symbols=${symbol}) printf '%s\\n' '${body}' ;;`)
        .join("\n");
      writeFileSync(tool, `#!/bin/bash\ncase "$1" in\n${cases}\nesac\n`);
      chmodSync(tool, 0o755);
    };

    // Stock binary with no runtime_proc.cwd import and no shared setter passes "none" and fails "shared".
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: false,
        definedNames: ["_start", "__wasm_call_ctors", "__main_void"],
      }),
    );
    verifyWasiGuest(path, { sdk, commandCwd: "none" });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing runtime_proc\.cwd import/,
    );

    // Binary with runtime_proc.cwd fails "none".
    writeFileSync(path, commandCwdModuleBytes({ includeRuntimeCwd: true }));
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "none" }),
      /must not import runtime_proc\.cwd/,
    );

    // Valid shared startup: _start (1) calls __waffle_init_command_cwd (2) before
    // __wasm_call_ctors (3) and __main_void (5), and __waffle_init_command_cwd calls
    // runtime_proc.cwd (0) before __wasilibc_set_initial_cwd (4).
    setBySymbol({
      _start: "  call 2\n  call 3\n  call 5",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    });
    verifyWasiGuest(path, { sdk, commandCwd: "shared" });

    // A Waffle command that links abort must resolve its SIGABRT hook and import its calls.
    const startup = ["_start", "__waffle_init_command_cwd", "__wasm_call_ctors"];
    const commandNames = startup.concat(["__wasilibc_set_initial_cwd", "__main_void", "abort"]);
    const abortCommand = (definedNames: readonly string[], runtimeImports: readonly string[]) =>
      writeFileSync(
        path,
        commandCwdModuleBytes({ includeRuntimeCwd: true, definedNames, runtimeImports }),
      );
    // Imports cwd (0), signal (1) and signal_mask (2) shift every defined function by two.
    setBySymbol({
      _start: "  call 4\n  call 5\n  call 7",
      __waffle_init_command_cwd: "  call 0\n  call 6",
    });
    abortCommand(commandNames.concat(["__waffle_abort"]), ["signal", "signal_mask"]);
    verifyWasiGuest(path, { sdk, commandCwd: "shared" });
    abortCommand(commandNames, ["signal", "signal_mask"]);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /did not resolve abort's __waffle_abort hook/,
    );
    setBySymbol({
      _start: "  call 2\n  call 3\n  call 5",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    });
    abortCommand(commandNames.concat(["__waffle_abort"]), []);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing runtime_proc\.signal/,
    );
    writeFileSync(path, commandCwdModuleBytes({ includeRuntimeCwd: true }));

    // Reversed order (constructors before cwd init) is rejected.
    setBySymbol({
      _start: "  call 3\n  call 2\n  call 5",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /must run before __wasm_call_ctors/,
    );

    // Reversed order (__main_void before cwd init) is rejected.
    setBySymbol({
      _start: "  call 5\n  call 2",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /must run before __main_void/,
    );

    // Weak no-op hook (does not call runtime_proc.cwd) is rejected.
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  nop",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /does not call runtime_proc\.cwd/,
    );

    // Hook calling runtime_proc.cwd and discarding it without calling __wasilibc_set_initial_cwd is rejected.
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  call 0\n  drop",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /does not call __wasilibc_set_initial_cwd/,
    );

    // Hook calling __wasilibc_set_initial_cwd before runtime_proc.cwd is rejected.
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  call 4\n  call 0",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /must read runtime_proc\.cwd before calling __wasilibc_set_initial_cwd/,
    );

    // Hook calling runtime_proc.cwd with no __wasilibc_set_initial_cwd linked at all is rejected.
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start", "__waffle_init_command_cwd", "__wasm_call_ctors"],
      }),
    );
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  call 0\n  drop",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing __wasilibc_set_initial_cwd/,
    );

    // Direct _start call to runtime_proc.cwd without __waffle_init_command_cwd is rejected (no inlined-discard bypass).
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start", "__wasm_call_ctors"],
      }),
    );
    setBySymbol({
      _start: "  call 0\n  drop\n  call 2",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing __waffle_init_command_cwd/,
    );
  });
});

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
    );
    verifyStandaloneWasiModule(path);
    assert.throws(
      () => verifyStandaloneWasiModule(path, { allowDirectAbiProbe: true }),
      /missing expected runtime_proc\.cwd import/,
    );

    // Raw artifact importing runtime_proc.cwd is rejected on stock route but accepted as direct ABI probe.
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start"],
        uncappedMemory: true,
      }),
    );
    assert.throws(() => verifyStandaloneWasiModule(path), /must not import runtime_proc\.cwd/);
    verifyStandaloneWasiModule(path, { allowDirectAbiProbe: true });

    // Any standalone artifact linking __wasilibc_set_initial_cwd is rejected.
    writeFileSync(
      path,
      commandCwdModuleBytes({
        includeRuntimeCwd: true,
        definedNames: ["_start", "__wasilibc_set_initial_cwd"],
        uncappedMemory: true,
      }),
    );
    assert.throws(
      () => verifyStandaloneWasiModule(path, { allowDirectAbiProbe: true }),
      /must not link shared __wasilibc_set_initial_cwd/,
    );
  });
});

test("runtime_proc verification keeps stock guests import-free and requires the signal hook", () => {
  fixture((path, sdk) => {
    const stockNames = ["_start", "__main_void", "abort"];
    const signalNames = stockNames.concat(["__waffle_abort"]);
    const signalImports = ["signal", "signal_mask"];
    const guest = (definedNames: readonly string[], runtimeImports: readonly string[] = []) =>
      writeFileSync(
        path,
        commandCwdModuleBytes({ includeRuntimeCwd: false, definedNames, runtimeImports }),
      );

    // close() keeps libc's weak no-op scanner without the real one or any prestat import.
    guest(stockNames.concat(["__wasilibc_populate_preopens"]));
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" });

    // abort without a signal call: no runtime_proc import and no hook.
    guest(stockNames);
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" });
    verifyStandaloneWasiModule(path);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "signals" }),
      /missing runtime_proc\.signal/,
    );

    // Any runtime_proc import fails a stock guest, not just cwd.
    guest(stockNames, ["signal"]);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" }),
      /stock guest must not import runtime_proc/,
    );
    assert.throws(() => verifyStandaloneWasiModule(path), /stock guest must not import runtime_proc/);

    // A linked __waffle_abort fails a stock guest even without imports.
    guest(signalNames);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "none" }),
      /must not link __waffle_abort/,
    );

    // Signal guests need abort's signal imports and the resolved hook. sigpending is optional.
    guest(signalNames, signalImports);
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "signals" });
    guest(signalNames, signalImports.concat(["signal_pending"]));
    verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "signals" });
    guest(stockNames, signalImports);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "signals" }),
      /did not resolve abort's __waffle_abort hook/,
    );
    guest(signalNames, ["signal"]);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, runtimeProc: "signals" }),
      /missing runtime_proc\.signal_mask/,
    );
  });
});

for (const retiredName of ["fd_filestat_get_ext", "path_filestat_get_ext"] as const) {
  test(`verifiers reject retired runtime_fs.${retiredName} in final artifacts`, () => {
    fixture((path, sdk) => {
      const bytes = new Uint8Array(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(
          section(1, [1, 0x60, 0, 0]),
          section(2, [1].concat(text("runtime_fs"), text(retiredName), [0, 0])),
          section(5, [1, 1, 1].concat(integer(4096))),
        ),
      );
      assert.ok(WebAssembly.validate(bytes), "retired-import fixture must be valid Wasm");
      writeFileSync(path, bytes);
      const pattern = new RegExp(`retired runtime_fs\\.${retiredName}`);
      assert.throws(() => verifyWasiGuest(path, { sdk }), pattern);
      assert.throws(
        () => verifyWasiGuest(path, { sdk, commandCwd: "none", runtimeProc: "none" }),
        pattern,
      );
      assert.throws(() => verifyStandaloneWasiModule(path), pattern);
    });
  });
}

function forkProfileModuleBytes(options: {
  readonly forkImports?: readonly string[];
  readonly includeTag?: boolean;
  readonly mutableGlobals?: number;
  readonly passiveData?: boolean;
}) {
  const {
    forkImports = ["fork_begin", "fork_restore", "fork_exit"],
    includeTag = true,
    mutableGlobals = 1,
    passiveData = false,
  } = options;
  const imports = integer(forkImports.length).concat(
    forkImports.flatMap((name) => text("runtime_proc").concat(text(name), [0, 0])),
  );
  const globals: number[] = [];
  for (let index = 0; index < mutableGlobals; index++) {
    globals.push(0x7f, 1, 0x41, 0, 0x0b);
  }
  globals.push(0x7f, 0, 0x41, 0, 0x0b);
  const globalSection = section(6, integer(mutableGlobals + 1).concat(globals));
  const tagSection = includeTag ? section(13, [1, 0, 0]) : [];
  const dataSection = passiveData ? section(11, [1, 1, 1, 0x41]) : [];
  const dataCountSection = passiveData ? section(12, [1]) : [];
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 0]),
      section(2, imports),
      section(3, [1, 0]),
      section(5, [1, 1, 1].concat(integer(4096))),
      tagSection,
      globalSection,
      dataCountSection,
      section(10, [1, 2, 0, 0x0b]),
      dataSection,
    ),
  );
}

test("Layer 3 fork profile verifier checks imports, standard EH, globals, data segments, and landing paths", () => {
  fixture((path, sdk, setDisassembly) => {
    const cleanHelper = [
      "00000001 <__waffle_fork>:",
      "  local.get 0",
      "  if",
      "    call 1",
      "    return",
      "  end",
      "  call 0",
      "  end",
    ].join("\n");
    const cleanInlined = [
      "00000001 <main>:",
      "  try_table (catch 0 0)",
      "  local.get 0",
      "  if",
      "    call 1",
      "    br 1",
      "  end",
      "  call 0",
      "  end",
    ].join("\n");

    writeFileSync(path, forkProfileModuleBytes({}));
    setDisassembly(cleanHelper);
    verifyWasiGuest(path, { sdk, forkProfile: "required" });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "none" }),
      /non-fork guest must not import runtime_proc\.fork_begin/,
    );

    setDisassembly(cleanInlined);
    verifyWasiGuest(path, { sdk, forkProfile: "required" });

    // Legacy EH opcodes fail Layer 3.
    setDisassembly(["00000001 <__waffle_fork>:", "  try", "  call 1", "  catch 0", "  end"].join("\n"));
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /forbids legacy EH opcodes/,
    );

    // Post-snapshot stack frame in landing helper fails Layer 3.
    setDisassembly(
      [
        "00000001 <__waffle_fork>:",
        "  global.get 0",
        "  i32.const 16",
        "  i32.sub",
        "  global.set 0",
        "  call 1",
        "  return",
      ].join("\n"),
    );
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /allocates a post-snapshot stack frame/,
    );

    // Memory load after fork_restore on an inlined landing arm fails Layer 3.
    setDisassembly(
      [
        "00000001 <main>:",
        "  try_table (catch 0 0)",
        "  if",
        "    call 1",
        "    local.get 0",
        "    i32.load 0",
        "    return",
        "  end",
      ].join("\n"),
    );
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /reads linear memory after fork_restore/,
    );

    // Table mutation instruction fails Layer 3.
    setDisassembly(`${cleanHelper}\n00000020 <mut>:\n  table.set 0\n  end`);
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /forbids mutable table instructions/,
    );

    // Missing fork import fails Layer 3.
    setDisassembly(cleanHelper);
    writeFileSync(path, forkProfileModuleBytes({ forkImports: ["fork_begin", "fork_restore"] }));
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /missing runtime_proc\.fork_exit/,
    );

    // Missing exception tag fails Layer 3.
    writeFileSync(path, forkProfileModuleBytes({ includeTag: false }));
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /missing a Wasm exception tag/,
    );

    // Extra mutable global fails Layer 3.
    writeFileSync(path, forkProfileModuleBytes({ mutableGlobals: 2 }));
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /allows only __stack_pointer as a mutable global/,
    );

    // Passive data segment fails Layer 3.
    writeFileSync(path, forkProfileModuleBytes({ passiveData: true }));
    assert.throws(
      () => verifyWasiGuest(path, { sdk, forkProfile: "required" }),
      /forbids passive data segments/,
    );

    // Non-fork module passes forkProfile: "none".
    writeFileSync(path, forkProfileModuleBytes({ forkImports: [], includeTag: false }));
    verifyWasiGuest(path, { sdk, forkProfile: "none" });
  });
});
