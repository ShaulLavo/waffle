import { sharedReservationFindings, unaccountedSharedConstruction } from "./shared-reservations.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { retireCommandGroup } from "../scripts/owned-command.ts";

const root = join(import.meta.dir, "..");
const repository = join(root, "../..");
const sharedFindings = sharedReservationFindings(root);
if (sharedFindings.length)
  throw new Error(`Unaccounted shared constructors: ${sharedFindings.join(", ")}`);
if (
  !unaccountedSharedConstruction(
    "browser/quality-seed.ts",
    "new SharedArrayBuffer(0, { maxByteLength: 1024 })",
  )
)
  throw new Error("Shared reservation guard accepted its seeded violation");
const stopped = new AbortController();
const stop = () => stopped.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

async function runGate(args: string[]): Promise<{ exit: number; output: string }> {
  const child = Bun.spawn([process.execPath, "run"].concat(args), {
    cwd: root,
    detached: true,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.any([AbortSignal.timeout(120_000), stopped.signal]),
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited.finally(() => retireCommandGroup(child.pid)),
  ]);
  return { exit, output: stdout + stderr };
}

async function mustFail(label: string, args: string[], evidence: string): Promise<void> {
  const { exit, output } = await runGate(args);
  if (exit === 0 || !output.includes(evidence)) {
    throw new Error(`${label}: expected a failing gate mentioning ${evidence}\n${output}`);
  }
  console.log(`PASS quality probe: ${label}`);
}

async function mustPass(label: string, args: string[]): Promise<void> {
  const { exit, output } = await runGate(args);
  if (exit !== 0) throw new Error(`${label}: expected the gate to pass\n${output}`);
  console.log(`PASS quality probe: ${label}`);
}

function cloneSource(name: string, salt: number): string {
  const steps = Array.from({ length: 14 }, (_, index) => {
    const shift = index + 1 + salt;
    return `  ${name}Value = Math.imul(${name}Value ^ (${name}Value >>> ${shift}), ${31 + index + salt});`;
  }).join("\n");
  return `export function ${name}(input: number): number {\n  let ${name}Value = input;\n${steps}\n  return ${name}Value;\n}\n`;
}

// Each invocation owns only these fresh paths. Cleanup also runs when a child fails or times out.
const directory = await mkdtemp(join(import.meta.dir, "quality-probe-"));
const probe = join(directory, "probe.ts");
const entry = join(root, "tests", `${basename(directory)}.test.ts`);
const javascript = entry.replace(/\.ts$/, ".js");
const site = join(repository, "site", "scripts", `${basename(directory)}.ts`);
// Ownership probes need production paths: a filesystem-kernel file and a process-owner file.
const kernelSeed = join(root, "vfs", "worker", `${basename(directory)}.ts`);
const pageSeed = join(root, "browser", `${basename(directory)}.ts`);
const ownerSeed = join(root, "proc", "owner", `${basename(directory)}.ts`);
const ownersMap = join(directory, "owners.md");
try {
  await writeFile(probe, "var qualityProbe = 1;\nconsole.log(qualityProbe);\n");
  await mustFail("lint", ["lint"], "no-var");
  await writeFile(probe, "console.log(name);\n");
  await mustFail("accidental browser-global name", ["lint"], "no-restricted-globals");
  await writeFile(probe, "export const qualityProbe: number = 'not a number';\n");
  await mustFail("strict tooling type check", ["check:tooling"], "TS2322");
  await rm(probe);
  await writeFile(
    javascript,
    "// @ts-check\n/** @type {number} */\nconst qualityProbe = 'not a number';\nconsole.log(qualityProbe);\n",
  );
  await mustFail("handwritten JavaScript", ["check:source"], "Handwritten JavaScript");
  await mustFail("authored JavaScript type check", ["check:tooling"], "TS2322");
  await rm(javascript);
  await writeFile(site, "export const qualityProbe: number = 'not a number';\n");
  await mustFail("separate site package type check", ["--cwd", "../../site", "typecheck"], "2322");
  await rm(site);
  await writeFile(probe, "export const qualityProbe={x:1}\n");
  await mustFail("formatter", ["format:check"], relative(root, probe));
  await writeFile(probe, "export const qualityProbe = 1;\n");
  await mustFail("unused file", ["unused"], relative(root, probe));
  await rm(probe);
  await writeFile(entry, "export const unusedEntryExport = 1;\n");
  await mustFail("unused export in a real test entry", ["unused"], "unusedEntryExport");
  await rm(entry);
  await writeFile(probe, cloneSource("qualityOriginal", 0));
  await writeFile(join(directory, "copy.ts"), cloneSource("qualityOriginal", 0));
  await mustFail("new exact clone", ["duplicates"], "new clone");
  await writeFile(join(directory, "copy.ts"), cloneSource("qualityRenamed", 3));
  await mustFail("new structural clone", ["duplicates", "--kind", "similar"], "new clone");
  await mustFail(
    "unexpectedly empty duplicate scan",
    ["duplicates", "--pattern", "**/*.quality-never"],
    "no files",
  );
  await ownershipProbes();
} finally {
  await rm(kernelSeed, { force: true });
  await rm(pageSeed, { force: true });
  await rm(ownerSeed, { force: true });
  await rm(directory, { recursive: true, force: true });
  await rm(entry, { force: true });
  await rm(javascript, { force: true });
  await rm(site, { force: true });
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}

/** Copies the owners map with one row added to the table under `heading`. */
async function seededMap(heading: string, row: string): Promise<string[]> {
  const lines = (
    await readFile(join(repository, "docs", "architecture", "owners.md"), "utf8")
  ).split("\n");
  const section = lines.indexOf(`## ${heading}`);
  const separator = lines.findIndex(
    (line, index) => index > section && /^\|[\s:|-]+\|$/.test(line),
  );
  lines.splice(separator + 1, 0, row);
  await writeFile(ownersMap, lines.join("\n"));
  return ["check:owners", "--map", ownersMap];
}

async function ownershipProbes(): Promise<void> {
  await writeFile(
    kernelSeed,
    'export type { KernelProcessTable } from "../kernel/process-table.js";\n',
  );
  await mustFail("new import of a retired module", ["lint"], "retired by `procfs-from-owner`");
  await rm(kernelSeed);
  // A retired name through the barrel entry, from a directory that sorts before the root files.
  await writeFile(pageSeed, 'export type { KernelProcessTable } from "../vfs/kernel/index.js";\n');
  await mustFail(
    "retired name through its barrel",
    ["lint"],
    "import from '../vfs/kernel/index.js'",
  );
  await rm(pageSeed);
  await writeFile(kernelSeed, 'export type { ProcessTable } from "../../proc/table.js";\n');
  await mustFail(
    "import from a caller the owners map does not allow",
    ["check:owners"],
    "imports proc/table.ts",
  );
  await writeFile(kernelSeed, "export class QualityProbeProcessTable {}\n");
  await mustFail(
    "second store outside the owner",
    ["check:owners"],
    "declares QualityProbeProcessTable",
  );
  await writeFile(
    kernelSeed,
    'import { ProcessTable } from "../../proc/table.js";\nexport const probe = new ProcessTable();\n',
  );
  await mustFail(
    "owner store constructed outside its owner",
    ["check:owners"],
    "constructs ProcessTable",
  );
  await rm(kernelSeed);
  await writeFile(ownerSeed, "export class QualityProbeProcessTable {}\n");
  await mustPass("a store the owner itself declares", ["check:owners"]);
  await rm(ownerSeed);
  const missing = await seededMap("Owners", "| Probe | `proc/quality-probe-missing.ts` | | | |");
  await mustFail(
    "owners map row naming a missing module",
    missing,
    "proc/quality-probe-missing.ts does not exist",
  );
  const stale = await seededMap(
    "Retired imports",
    "| `proc/stub.ts` | | `retire-test-engines` | `proc/abi.ts` |",
  );
  await mustFail("stale retired-import exemption", stale, "proc/abi.ts no longer imports it");
  const fixed = await seededMap(
    "Known violations",
    "| `proc/abi.ts imports proc/table.ts` | `tty-owner` |",
  );
  await mustFail("known violation that no longer occurs", fixed, "no longer occurs");
}
