import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dir, "../../..");
const temporary =
  process.env.WAFFLE_RELAY_TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir());
const scratch = mkdtempSync(join(temporary, "waffle-relay-size-"));

async function bundle(entry: string) {
  const result = await Bun.build({
    entrypoints: [resolve(root, entry)],
    target: "browser",
    format: "esm",
    minify: true,
    splitting: true,
    outdir: scratch,
    metafile: true,
  });
  assert.ok(result.success, result.logs.map(String).join("\n"));
  assert.ok(result.metafile);
  const outputs = result.metafile.outputs;
  const entryKey = Object.keys(outputs).find(
    (key) => resolve(outputs[key]?.entryPoint ?? "") === resolve(root, entry),
  );
  assert.ok(entryKey, "Missing bundle entry");
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visited.has(key)) return;
    visited.add(key);
    for (const dependency of outputs[key]?.imports ?? []) {
      if (dependency.kind === "import-statement" && dependency.path in outputs)
        visit(dependency.path);
    }
  };
  visit(entryKey);
  const initialInputs = Array.from(visited).flatMap((key) =>
    Object.keys(outputs[key]?.inputs ?? {}),
  );
  const initial = result.outputs.filter((output) => visited.has(`./${basename(output.path)}`));
  let raw = 0,
    gzip = 0;
  for (const output of initial) {
    const bytes = Buffer.from(await output.arrayBuffer());
    raw += bytes.byteLength;
    gzip += gzipSync(bytes, { level: 9 }).byteLength;
  }
  return { raw, gzip, initialInputs, allInputs: Object.keys(result.metafile.inputs) };
}

try {
  const after = await bundle("packages/waffle/index.ts");
  assert.ok(
    !after.allInputs.some((input) => input.includes("@waffle-os/relay")),
    "Relay entered the runtime dependency graph",
  );
  assert.ok(
    !after.initialInputs.some((input) => /net\/helper\.ts$/.test(input)),
    "Network helper entered the eager runtime graph",
  );
  const client = await bundle("packages/waffle-relay/src/index.ts");
  assert.ok(
    !client.initialInputs.some((input) => /tcp-(websocket|webtransport)\.ts$/.test(input)),
    "TCP carrier entered the eager client graph",
  );
  assert.ok(
    !client.allInputs.some((input) => /node-websocket/.test(input)),
    "Node WebSocket adapter entered the browser graph",
  );
  console.log(
    JSON.stringify(
      {
        runtimeInitial: { raw: after.raw, gzip: after.gzip },
        client: { raw: client.raw, gzip: client.gzip },
        relayInRuntimeGraph: false,
        networkHelperInInitialGraph: false,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
