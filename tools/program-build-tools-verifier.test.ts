import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { verifyWasiGuest } from "./program-build-tools.ts";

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

function commandCwdModuleBytes(includeRuntimeCwd: boolean, exportStart = true) {
  const imports = includeRuntimeCwd
    ? [1].concat(text("runtime_proc").concat(text("cwd"), [0, 0]))
    : [0];
  const base = includeRuntimeCwd ? 1 : 0;
  // Defined functions: _start (base), __waffle_init_command_cwd (base+1),
  // __wasm_call_ctors (base+2), __wasilibc_set_initial_cwd (base+3).
  const names = [4].concat(
    integer(base),
    text("_start"),
    integer(base + 1),
    text("__waffle_init_command_cwd"),
    integer(base + 2),
    text("__wasm_call_ctors"),
    integer(base + 3),
    text("__wasilibc_set_initial_cwd"),
  );
  const exportsSection = exportStart
    ? section(7, [1].concat(text("_start"), [0], integer(base)))
    : [];
  const emptyBody = [2, 0, 0x0b];
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, [1, 0x60, 0, 0]),
      section(2, imports),
      section(3, [4, 0, 0, 0, 0]),
      section(5, [1, 1, 1].concat(integer(4096))),
      exportsSection,
      section(10, [4].concat(emptyBody, emptyBody, emptyBody, emptyBody)),
      section(0, text("name").concat(section(1, names))),
    ),
  );
}

test("verifier enforces shared command-cwd startup ordering and rejects stock/legacy patterns", () => {
  fixture((path, sdk) => {
    const tool = resolve(sdk, "bin/llvm-objdump");
    const setBySymbol = (map: Record<string, string>) => {
      const cases = Object.entries(map)
        .map(([symbol, body]) => `  --disassemble-symbols=${symbol}) printf '%s\\n' '${body}' ;;`)
        .join("\n");
      writeFileSync(tool, `#!/bin/bash\ncase "$1" in\n${cases}\nesac\n`);
      chmodSync(tool, 0o755);
    };

    // Stock binary with no runtime_proc.cwd import passes "none" and fails "shared".
    writeFileSync(path, commandCwdModuleBytes(false));
    verifyWasiGuest(path, { sdk, commandCwd: "none" });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /missing runtime_proc\.cwd import/,
    );

    // Binary with runtime_proc.cwd fails "none".
    writeFileSync(path, commandCwdModuleBytes(true));
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "none" }),
      /must not import runtime_proc\.cwd/,
    );

    // Valid shared startup: _start calls __waffle_init_command_cwd (2) before __wasm_call_ctors (3),
    // and __waffle_init_command_cwd calls runtime_proc.cwd (0) and __wasilibc_set_initial_cwd (4).
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    });
    verifyWasiGuest(path, { sdk, commandCwd: "shared" });

    // Reversed order (constructors before cwd init) is rejected.
    setBySymbol({
      _start: "  call 3\n  call 2",
      __waffle_init_command_cwd: "  call 0\n  call 4",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /must run before __wasm_call_ctors/,
    );

    // Weak no-op hook (does not call runtime_proc.cwd) is rejected even if runtime_proc.cwd is imported elsewhere.
    setBySymbol({
      _start: "  call 2\n  call 3",
      __waffle_init_command_cwd: "  nop",
    });
    assert.throws(
      () => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      /does not call runtime_proc\.cwd/,
    );
  });
});
