// Producer-only parity check. Consumer suites have neither a CLI nor a Rust toolchain.
import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts"
import { loadWafflify } from "../packages/waffle/interrupt/wafflify.ts"
import { WasmForkImport, WasmImportModule, WasmOp } from "../packages/waffle/memory/wasm-format.ts"
import {
  assembleWasmModule,
  I32,
  i32Const,
  wasmName,
} from "../packages/waffle/tests/fixtures/n1-wasm-programs.ts"
import { wasiCat } from "../packages/waffle/tests/fixtures/wasi-cat.ts"
import { guestModule, wait32, wait64 } from "../packages/waffle/tests/threads-guest-module.ts"
import { wafflifyExecutable } from "./program-wafflify.ts"

const cli = wafflifyExecutable()

const fork = assembleWasmModule({
  types: [
    [0x60, 2, I32, I32, 1, I32],
    [0x60, 0, 1, I32],
    [0x60, 0, 0],
  ],
  imports: [
    wasmName("wafflify").concat(wasmName("suspend"), [0, 0]),
    wasmName(WasmImportModule.RuntimeProc).concat(wasmName(WasmForkImport.Reserve), [0, 1]),
    wasmName(WasmImportModule.RuntimeProc).concat(wasmName(WasmForkImport.Resume), [0, 1]),
  ],
  startTypeIndex: 2,
  startFuncIndex: 3,
  body: [0, WasmOp.Call, 1, WasmOp.Drop].concat(i32Const(1024), i32Const(65536), [
    WasmOp.Call,
    0,
    WasmOp.Drop,
    WasmOp.Call,
    2,
    WasmOp.Drop,
    WasmOp.End,
  ]),
})

const cases = [
  { name: "ordinary", input: wasiCat(), profile: InterruptProfile.Ordinary },
  { name: "fork", input: fork, profile: InterruptProfile.Ordinary },
  {
    name: "waits",
    input: guestModule({ initial: wait32(0), secondary: wait64(8) }),
    profile: InterruptProfile.Supervised,
  },
]

test.each(cases)(
  "Wasm output and receipt agree with the CLI for $name",
  async ({ input, profile }) => {
    const directory = mkdtempSync(join(tmpdir(), "wafflify-parity-"))
    try {
      const source = join(directory, "in.wasm")
      const output = join(directory, "out.wasm")
      const receipt = join(directory, "receipt.json")
      writeFileSync(source, input)
      execFileSync(cli, [
        "process",
        source,
        "-o",
        output,
        "--profile",
        profile,
        "--receipt",
        receipt,
        "--json",
      ])
      const process = await loadWafflify()
      const actual = process(input, profile)
      expect(actual.bytes).toEqual(new Uint8Array(readFileSync(output)))
      expect(actual.receipt).toEqual(JSON.parse(readFileSync(receipt, "utf8")))
      expect(WebAssembly.validate(actual.bytes)).toBe(true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
  300_000,
)
