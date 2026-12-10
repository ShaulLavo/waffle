import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { wasiBuildConfiguration, wasiSysrootCommand } from "./program-build-tools.ts";
import { commandProcessImports, ENOSYS, stockRuntimeNet } from "./program-wasi-command.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const recipe = { root: repoRoot, waffle: resolve(repoRoot, "packages/waffle") };
const RUNTIME_PROC = "runtime_proc";
const RUNTIME_NET = "runtime_net";
// libc.a's alarm, setitimer and timer_* import these; no host timer can deliver their signal.
const TIMER_IMPORTS = [
  "itimer_get",
  "itimer_set",
  "timer_create",
  "timer_settime",
  "timer_gettime",
  "timer_getoverrun",
  "timer_delete",
];

test("the command harness answers every runtime_proc import libc.a and waffle-command-cwd.o can link", () => {
  const [command, args] = wasiSysrootCommand(recipe);
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" });
  const config = wasiBuildConfiguration(recipe, { commandCwd: true });
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-imports-"));
  try {
    const main = resolve(scratch, "main.c");
    const output = resolve(scratch, "all.wasm");
    writeFileSync(main, "int main(void) { return 0; }\n");
    // The whole archive without --gc-sections keeps every import any libc.a member declares.
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      "-Wl,--no-gc-sections",
      main,
      config.commandCwdObject,
      "-Wl,--whole-archive",
      resolve(config.sysroot, "lib", config.target, "libc.a"),
      "-Wl,--no-whole-archive",
      "-o",
      output,
    ]);
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(output)))
      .filter((entry) => entry.module === RUNTIME_PROC)
      .map((entry) => entry.name);
    assert.ok(imports.length > 0, "expected libc.a to link runtime_proc imports");
    const answered = commandProcessImports(() => new WebAssembly.Memory({ initial: 1 }), "/");
    assert.deepEqual(
      imports.filter((name) => !Object.hasOwn(answered, name)),
      [],
      "runtime_proc imports a command can link but the harness does not answer",
    );
    const timers = imports.filter((name) => TIMER_IMPORTS.includes(name));
    assert.deepEqual(timers.toSorted(), TIMER_IMPORTS.toSorted(), "libc.a's timer imports");
    for (const name of timers) {
      const stub = Reflect.get(answered, name) as () => number;
      assert.equal(stub(), -ENOSYS, `${name} must report ENOSYS so libc never thinks a timer is armed`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the command harness answers every runtime_net import of waffle-sockets.o with ENOSYS", () => {
  const [command, args] = wasiSysrootCommand(recipe);
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" });
  const config = wasiBuildConfiguration(recipe, { commandCwd: true, sockets: true });
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-net-imports-"));
  try {
    const main = resolve(scratch, "main.c");
    const output = resolve(scratch, "net.wasm");
    writeFileSync(main, "int main(void) { return 0; }\n");
    // Without --gc-sections the whole object stays, with every import it can link.
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      "-Wl,--no-gc-sections",
      main,
      config.commandCwdObject,
      config.socketsObject,
      "-o",
      output,
    ]);
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(output)))
      .filter((entry) => entry.module === RUNTIME_NET)
      .map((entry) => entry.name);
    assert.ok(imports.length > 0, "expected waffle-sockets.o to link runtime_net imports");
    assert.deepEqual(
      imports.filter((name) => !Object.hasOwn(stockRuntimeNet, name)),
      [],
      "runtime_net imports a command can link but the harness does not answer",
    );
    // runtime_net reports a positive WASI errno, unlike runtime_proc's negative one.
    for (const name of imports) assert.equal(Reflect.get(stockRuntimeNet, name)(), ENOSYS, name);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
