import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { rgCases, rgFiles, rgUnsupported } from "../tests/helpers/rg-fixtures.ts";

const root = resolve(import.meta.dirname, "..");
const harness = resolve(root, "../../tools/program-wasi-command.ts");
const native = process.argv[2] === "--native" ? process.argv[3] : undefined;
assert.ok(
  process.argv.length === 2 || (native && process.argv.length === 4),
  "Use [--native <rg executable>]",
);

async function seedTree(directory: string) {
  for (const [name, text] of Object.entries(rgFiles)) {
    const path = resolve(directory, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
}

function runWasi(
  guest: string,
  hostRoot: string,
  cwd: string,
  args: readonly string[],
  options: { readonly stdin?: string; readonly env?: readonly string[] } = {},
) {
  const envFlags = (options.env ?? []).flatMap((entry) => ["--env", entry]);
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      harness,
      "--dir",
      `/=${hostRoot}`,
      "--cwd",
      cwd,
      "--argv0",
      "rg",
    ].concat(envFlags, ["--", guest], args),
    { input: options.stdin ?? "", encoding: "utf8" },
  );
  if (result.error) throw result.error;
  return result;
}

const scratch = await mkdtemp(resolve(root, ".build/rg-fixtures-"));
try {
  await seedTree(scratch);
  const guest = resolve(root, "dist/rg.wasm");
  for (const fixture of rgCases) {
    const result = native
      ? spawnSync(native, fixture.args, { cwd: scratch, input: fixture.stdin, encoding: "utf8" })
      : runWasi(guest, scratch, "/", fixture.args, { stdin: fixture.stdin });
    if (result.error) throw result.error;
    assert.equal(result.status, fixture.status, fixture.name);
    assert.equal(result.stdout, fixture.stdout, fixture.name);
    if (fixture.error) assert.ok(result.stderr.includes(fixture.error), result.stderr);
    else assert.equal(result.stderr, "", fixture.name);
  }
  if (!native) {
    const nested = resolve(scratch, "nested-root");
    const subdir = resolve(nested, "workspace/café");
    await seedTree(subdir);
    const recursive = rgCases[0];
    assert.ok(recursive);
    for (const env of [[], ["PWD=/missing-working-directory"]] as const) {
      const result = runWasi(guest, nested, "/workspace/café", recursive.args, { env });
      assert.equal(result.status, recursive.status, `non-root cwd (${env.join(",")})`);
      assert.equal(result.stdout, recursive.stdout, `non-root cwd (${env.join(",")})`);
      assert.equal(result.stderr, "", `non-root cwd (${env.join(",")})`);
    }
    const missingCwd = runWasi(guest, scratch, "/missing-working-directory", ["needle", "."]);
    assert.equal(missingCwd.status, 2, "missing kernel working directory");
    assert.match(missingCwd.stderr, /No such file or directory/);
  }
  for (const fixture of native ? [] : rgUnsupported) {
    const result = runWasi(
      guest,
      scratch,
      "/",
      Array.from<string>(fixture.args).concat("needle", "."),
    );
    assert.equal(result.status, 2);
    assert.ok(result.stderr.includes(fixture.error), result.stderr);
  }
  console.log(
    `ripgrep ${native ? "native" : "WASI"}: ${rgCases.length} behavior cases and ${native ? 0 : rgUnsupported.length} platform errors passed`,
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
