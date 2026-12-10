import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { wasiBuildConfiguration, wasiSysrootCommand } from "./program-build-tools.ts";
import {
  commandProcessImports,
  ENOSYS,
  stockRuntimeFs,
  stockRuntimeNet,
} from "./program-wasi-command.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const recipe = { root: repoRoot, waffle: resolve(repoRoot, "packages/waffle") };
const RUNTIME_PROC = "runtime_proc";
const RUNTIME_NET = "runtime_net";
const RUNTIME_FS = "runtime_fs";
const harness = resolve(import.meta.dirname, "program-wasi-command.ts");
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

test("the command harness serves the profile's opens and truncates through Preview 1", () => {
  const [command, args] = wasiSysrootCommand(recipe);
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" });
  const config = wasiBuildConfiguration(recipe, { commandCwd: true });
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-fs-"));
  try {
    const main = resolve(scratch, "main.c");
    const all = resolve(scratch, "all.wasm");
    const program = resolve(scratch, "fs.wasm");
    // Each step returns its own status, so a failure names the call that broke.
    writeFileSync(
      main,
      `#include <fcntl.h>
#include <string.h>
#include <unistd.h>
int main(void) {
  int fd = open("/work/f", O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (fd < 0) return 10;
  if (write(fd, "hello", 5) != 5) return 11;
  if (close(fd) != 0) return 12;
  if (truncate("/work/f", 2) != 0) return 13;
  fd = open("/work/f", O_RDWR | O_APPEND);
  if (fd < 0) return 14;
  if (write(fd, "!", 1) != 1) return 15;
  return close(fd) == 0 ? 0 : 16;
}
`,
    );
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      "-Wl,--no-gc-sections",
      main,
      config.commandCwdObject,
      "-o",
      all,
    ]);
    // Without --gc-sections the profile object keeps every runtime_fs import it can link.
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(all)))
      .filter((entry) => entry.module === RUNTIME_FS)
      .map((entry) => entry.name);
    const answered = stockRuntimeFs(
      () => assert.fail("no Preview 1 call while listing imports"),
      () => new WebAssembly.Memory({ initial: 1 }),
    );
    assert.ok(imports.includes("path_truncate"), "expected the profile to link path_truncate");
    assert.deepEqual(
      imports.filter((name) => !Object.hasOwn(answered, name)),
      [],
      "runtime_fs imports a command can link but the harness does not answer",
    );
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      main,
      config.commandCwdObject,
      "-o",
      program,
    ]);
    const work = resolve(scratch, "work");
    mkdirSync(work);
    // The harness runs on Node's WASI, which Bun's test runner does not provide.
    execFileSync("node", [
      "--disable-warning=ExperimentalWarning",
      harness,
      "--cwd",
      "/work",
      "--dir",
      `/work=${work}`,
      "--",
      program,
    ]);
    assert.equal(readFileSync(resolve(work, "f"), "utf8"), "he!");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
