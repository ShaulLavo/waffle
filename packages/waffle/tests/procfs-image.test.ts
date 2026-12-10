import { afterEach, expect, test } from "bun:test";
import { createRuntime, type Runtime } from "../index.js";
import type { DescriptorTable } from "../core/descriptors.js";
import { createProgramShell } from "./fixtures/program-shell.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

// `/proc/<pid>` names a process's program the way Linux does. The expectations below match a
// native Linux run of a script `a-script-with-a-long-name` whose first line is
// `#!/usr/bin/cat FILE`: `status` shows `Name:\ta-script-with-a` (the script's basename, cut at
// 15 bytes), `cmdline` holds the interpreter, its argument and the script path, and `exe` is the
// interpreter.
const decoder = new TextDecoder();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeRuntime(): Runtime {
  const runtime = createRuntime({ filesystem: { storage: "memory" } });
  cleanups.push(() => runtime.dispose());
  return runtime;
}

test("a #! script's /proc shows its interpreter's argv and exe under the script's own name", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  const cat = wasiCat();
  await runtime.filesystem.mkdirp("/bin");
  await runtime.filesystem.writeFile("/bin/cat", cat, { mode: 0o755 });
  const script = "/tmp/a-script-with-a-long-name";
  const tables: DescriptorTable[] = [];
  cleanups.push(async () => {
    for (const table of tables) table.dispose();
  });
  const shell = await createProgramShell(runtime, tables);
  // `cat FILE` reads argv[1]: the interpreter argument names the `/proc` file it prints.
  const catSelf = async (file: string) => {
    await runtime.filesystem.writeFile(script, `#!/bin/cat ${file}\n`, { mode: 0o755 });
    shell.output.length = 0;
    expect(await shell.exec(script, [script])).toEqual({ kind: "exited", code: 0, status: 0 });
    return shell.output.join("");
  };
  expect(await catSelf("/proc/self/status")).toContain("Name:\ta-script-with-a\n");
  expect(await catSelf("/proc/self/cmdline")).toBe(`/bin/cat\0/proc/self/cmdline\0${script}\0`);
  // `exe` links to the interpreter's file, so reading through it reads the interpreter.
  expect(await catSelf("/proc/self/exe")).toBe(decoder.decode(cat));
});

test("a program's name cannot forge a status line: a newline and a backslash print escaped", async () => {
  const runtime = makeRuntime();
  await runtime.filesystem.ready();
  await runtime.filesystem.mkdirp("/bin");
  await runtime.filesystem.writeFile("/bin/cat", wasiCat(), { mode: 0o755 });
  const tables: DescriptorTable[] = [];
  cleanups.push(async () => {
    for (const table of tables) table.dispose();
  });
  const shell = await createProgramShell(runtime, tables);
  const script = "/tmp/n\\a\nUid:\t0";
  await runtime.filesystem.writeFile(script, "#!/bin/cat /proc/self/status\n", { mode: 0o755 });
  expect(await shell.exec(script, [script])).toEqual({ kind: "exited", code: 0, status: 0 });
  const lines = shell.output.join("").split("\n");
  expect(lines[0]).toBe("Name:\tn\\\\a\\nUid:\t0");
  expect(lines.filter((line) => line.startsWith("Uid:"))).toHaveLength(1);
});

test("only the page publishes a resolved image: the borrowed filesystem does not carry it", () => {
  const runtime = makeRuntime();
  expect("publishImage" in runtime.filesystem).toBe(false);
  expect("stageSuccessor" in runtime.filesystem).toBe(false);
});
