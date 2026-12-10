import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WASI } from "node:wasi";
import {
  commandProcessImports,
  stockRuntimeFs,
  type StockPreview1,
} from "../../../tools/program-wasi-command.ts";
import { releaseDirectory } from "../scripts/build-findutils.ts";

const wasmPath = process.env.WAFFLE_FIND_WASM ?? join(releaseDirectory, "find.wasm");

interface FindRunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

async function runFind(
  module: WebAssembly.Module,
  scratch: string,
  args: string[],
  options: FindRunOptions = {},
) {
  const stdoutPath = join(scratch, "stdout");
  const stderrPath = join(scratch, "stderr");
  await using stdout = await open(stdoutPath, "w");
  await using stderr = await open(stderrPath, "w");
  const wasi = new WASI({
    version: "preview1",
    args: ["find"].concat(args),
    env: options.env ?? {},
    preopens: { "/": join(scratch, "root") },
    stdout: stdout.fd,
    stderr: stderr.fd,
    returnOnExit: true,
  });
  const state: { memory?: WebAssembly.Memory } = {};
  const runtimeProc = commandProcessImports(() => {
    assert.ok(state.memory, "WASI command memory is required before cwd");
    return state.memory;
  }, options.cwd ?? "/");
  const instance = await WebAssembly.instantiate(module, {
    ...wasi.getImportObject(),
    runtime_proc: runtimeProc,
    runtime_fs: stockRuntimeFs(
      () => wasi.wasiImport as unknown as StockPreview1,
      () => {
        assert.ok(state.memory, "WASI command memory is required before runtime_fs");
        return state.memory;
      },
    ),
  });
  assert.ok(instance.exports.memory instanceof WebAssembly.Memory);
  state.memory = instance.exports.memory;
  const status = wasi.start(instance);
  return {
    status,
    stdout: await readFile(stdoutPath, "utf8"),
    stderr: await readFile(stderrPath, "utf8"),
  };
}

test("WASI find rejects unsupported metadata predicates before traversal", async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-find-wasi-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(join(scratch, "root"));
  await writeFile(join(scratch, "root", "-fstype"), "fixture");
  const module = await WebAssembly.compile(await readFile(wasmPath));
  const unsupported = [
    ["-uid", "0"],
    ["-gid", "0"],
    ["-user", "0"],
    ["-group", "0"],
    ["-nouser"],
    ["-nogroup"],
    ["-fstype", "tmpfs"],
  ];
  for (const predicate of unsupported) {
    const result = await runFind(module, scratch, ["/", "!"].concat(predicate, "-print"));
    assert.equal(result.status, 1, predicate[0]);
    assert.equal(result.stdout, "", predicate[0]);
    assert.ok(result.stderr.includes(`${predicate[0]} is unsupported on WASI`), result.stderr);
  }
  assert.deepEqual(await runFind(module, scratch, ["/", "-name", "-fstype", "-print"]), {
    status: 0,
    stdout: "/-fstype\n",
    stderr: "",
  });
});

test("WASI find resolves relative traversal and -files0-from from runtime_proc.cwd regardless of PWD", async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-find-cwd-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const workdir = join(scratch, "root", "workspace", "café");
  await mkdir(join(workdir, "sub"), { recursive: true });
  await writeFile(join(workdir, "sub", "a.txt"), "ok");
  await writeFile(join(workdir, "roots"), "sub/a.txt\0");
  const module = await WebAssembly.compile(await readFile(wasmPath));
  const envs: readonly Record<string, string>[] = [{}, { PWD: "/forged/missing" }];
  for (const env of envs) {
    assert.deepEqual(
      await runFind(module, scratch, ["sub", "-type", "f", "-print"], {
        cwd: "/workspace/café",
        env,
      }),
      { status: 0, stdout: "sub/a.txt\n", stderr: "" },
    );
    assert.deepEqual(
      await runFind(module, scratch, ["-files0-from", "roots", "-print"], {
        cwd: "/workspace/café",
        env,
      }),
      { status: 0, stdout: "sub/a.txt\n", stderr: "" },
    );
  }
});
