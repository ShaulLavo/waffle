// Node's Preview 1 host plus Waffle's stock command imports. The CPython build also
// invokes this file directly for its unprepared interpreter's startup checks.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { WASI } from "node:wasi"
import { WasmImportModule } from "../wasm-format.ts"
import {
  commandProcessImports,
  stockRuntimeFs,
  stockRuntimeNet,
  type StockPreview1,
} from "../program-wasi-command.ts"

export const intrinsic = "wafflify"
export const control = "no_forks"
export const gates = "fixture_proc"
export const reserve = "fork_reserve"
export const resume = "fork_resume"
export const suspend = "suspend"

const pid = 100
const parentPid = 1

function forbidden(operation: string) {
  return (): never => {
    throw new Error(`Unexpected ${operation} in fork-free workload`)
  }
}

export function execute(
  module: WebAssembly.Module,
  root: string,
  args: string[],
  stdout: number,
  stderr: number,
) {
  const wasi = new WASI({
    version: "preview1",
    args,
    env: { PATH: "/bin", PYTHONHASHSEED: "1", PYTHONDONTWRITEBYTECODE: "1" },
    preopens: { "/": root },
    stdout,
    stderr,
    returnOnExit: true,
  })
  let instance: WebAssembly.Instance
  const memory = () => {
    const exported = instance.exports.memory
    assert.ok(exported instanceof WebAssembly.Memory)
    return exported
  }
  const preview = () => wasi.wasiImport as unknown as StockPreview1
  const processImports = commandProcessImports(
    memory,
    "/",
    () => instance.exports.__waffle_signal_dispatch,
  )
  // Dash links the process object. It reads its process IDs at startup, but
  // the fork-free rows must not need any other process services.
  const unserved = WebAssembly.Module.imports(module).filter(
    (entry) => entry.module === WasmImportModule.RuntimeProc,
  )
  const reject = Object.fromEntries(unserved.map(({ name }) => [name, forbidden(name)]))
  instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: wasi.wasiImport,
    runtime_fs: stockRuntimeFs(preview, memory),
    runtime_net: stockRuntimeNet,
    runtime_proc: {
      ...reject,
      ...processImports,
      process_id: () => pid,
      parent_process_id: () => parentPid,
    },
    [gates]: {
      [reserve]: forbidden(reserve),
      [resume]: forbidden(resume),
      wait3: forbidden("wait3"),
    },
    [control]: { [suspend]: forbidden(suspend) },
    [intrinsic]: { [suspend]: forbidden(suspend) },
  })
  return wasi.start(instance)
}

if (import.meta.main) {
  const [root, argv0, file, ...args] = process.argv.slice(2)
  assert.ok(root && argv0 && file)
  process.exitCode = execute(
    new WebAssembly.Module(readFileSync(file)),
    root,
    [argv0].concat(args),
    process.stdout.fd,
    process.stderr.fd,
  )
}
