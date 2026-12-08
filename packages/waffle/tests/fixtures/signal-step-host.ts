// Runs signal-guest.wasm's reset-handler case over the kernel's signal cells and sends a second
// SIGUSR1, as another process would, right after libc dequeues the first and before its
// SA_RESETHAND handler runs. The handler owns the first delivery: it must run, and the second
// delivery, held by the handler's mask, ends the process when the mask is restored.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";
import { CommandSignalExit, commandSignalImports } from "../../../../tools/program-wasi-command.ts";

const SIGUSR1 = 10;
const ENOSYS = 52;

const [, , guest] = process.argv;
assert.ok(guest, "Expected signal-guest.wasm");
const module = new WebAssembly.Module(readFileSync(guest));
const wasi = new WASI({
  version: "preview1",
  args: ["signal-guest", "reset-handler"],
  env: {},
  returnOnExit: true,
});
const bound: { memory?: WebAssembly.Memory; dispatch?: unknown } = {};
const signals = commandSignalImports(
  () => {
    assert.ok(bound.memory, "memory is bound before any signal call");
    return bound.memory;
  },
  () => bound.dispatch,
);
let sent = false;
const runtimeProc: Record<string, (...args: number[]) => number> = {
  // This case spawns and execs nothing.
  spawn: () => -ENOSYS,
  exec: () => -ENOSYS,
  job_of: () => -ENOSYS,
  wait_job: () => -ENOSYS,
  signal: signals.signal,
  signal_mask: signals.signal_mask,
  signal_pending: signals.signal_pending,
  sigsuspend: signals.sigsuspend,
  claim_signal(infoPtr: number): number {
    const taken = signals.claim_signal(infoPtr);
    if (taken !== SIGUSR1 || sent) return taken;
    sent = true;
    assert.equal(signals.signal(SIGUSR1, 3), 0, "the second send ended the process");
    return taken;
  },
};
for (const { module: namespace, name } of WebAssembly.Module.imports(module)) {
  if (namespace === "runtime_proc") assert.ok(Object.hasOwn(runtimeProc, name), name);
}
const instance = new WebAssembly.Instance(module, {
  ...wasi.getImportObject(),
  runtime_proc: runtimeProc,
});
assert.ok(instance.exports.memory instanceof WebAssembly.Memory);
bound.memory = instance.exports.memory;
bound.dispatch = instance.exports.__waffle_signal_dispatch;
let status: number;
try {
  status = wasi.start(instance);
} catch (error) {
  if (!(error instanceof CommandSignalExit)) throw error;
  status = error.status;
}
assert.ok(sent, "libc never dequeued SIGUSR1");
process.exitCode = status;
