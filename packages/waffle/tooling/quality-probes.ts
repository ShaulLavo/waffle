import { sharedReservationFindings, unaccountedSharedConstruction } from "./shared-reservations.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function mustPass(label: string, args: string[], evidence = ""): Promise<void> {
  const { exit, output } = await runGate(args);
  if (exit !== 0 || !output.includes(evidence))
    throw new Error(`${label}: expected a passing gate mentioning ${evidence}\n${output}`);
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
// Ownership probes need production paths: a filesystem-kernel file and a nested browser directory.
const kernelSeed = join(root, "vfs", "worker", `${basename(directory)}.ts`);
// A nested directory whose `runtime.ts` must not escape checks meant for the root `runtime.ts`.
const nestedSeed = join(root, "browser", basename(directory));
const ownersMap = join(directory, "owners.md");
const realMap = join(repository, "docs", "architecture", "owners.md");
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
  await gitBaseProbes();
} finally {
  await rm(kernelSeed, { force: true });
  await rm(nestedSeed, { recursive: true, force: true });
  await rm(directory, { recursive: true, force: true });
  await rm(entry, { force: true });
  await rm(javascript, { force: true });
  await rm(site, { force: true });
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}

/** Copies the owners map with rows added to the table under each heading. */
async function seededMap(rows: Record<string, string>): Promise<string> {
  const lines = (await readFile(realMap, "utf8")).split("\n");
  for (const [heading, row] of Object.entries(rows)) {
    const section = lines.indexOf(`## ${heading}`);
    const separator = lines.findIndex(
      (line, index) => index > section && /^\|[\s:|-]+\|$/.test(line),
    );
    lines.splice(separator + 1, 0, row);
  }
  await writeFile(ownersMap, lines.join("\n"));
  return ownersMap;
}

/** The owners check against `map`, compared with `base` instead of the merge-base map. */
function ownersCheck(map: string, base = map): string[] {
  return ["check:owners", "--map", map, "--base-map", base];
}

async function retiredImportProbes(): Promise<void> {
  const seed = `vfs/worker/${basename(kernelSeed)}`;
  // Each spelling resolves to vfs/kernel/process-table.ts.
  await writeFile(
    kernelSeed,
    'import type { KernelProcessTable } from ".././/kernel/./process-table.js";\nexport type Probe = KernelProcessTable;\n',
  );
  await mustFail(
    "retired name through another path spelling",
    ["check:owners"],
    `${seed}:1 loads KernelProcessTable from vfs/kernel/process-table.ts`,
  );
  await writeFile(kernelSeed, 'export const probe = () => import("../kernel/process-table.js");\n');
  await mustFail(
    "retired module through a literal dynamic import",
    ["check:owners"],
    `${seed}:1 loads KernelProcessTable from vfs/kernel/process-table.ts`,
  );
  await writeFile(kernelSeed, 'export const probe = () => import("../../pr\\u006fc/stub.js");\n');
  await mustFail(
    "retired module through an escaped dynamic import literal",
    ["check:owners"],
    `${seed}:1 loads proc/stub.ts`,
  );
  await writeFile(
    kernelSeed,
    'export type Probe = import("../kernel/index.js").KernelProcessTable;\n',
  );
  await mustFail(
    "retired name through an inline import type",
    ["check:owners"],
    `${seed}:1 loads KernelProcessTable from vfs/kernel/index.ts`,
  );
  await rm(kernelSeed);
  await mkdir(nestedSeed);
  await writeFile(join(nestedSeed, "runtime.ts"), 'export * from "../../proc/stub.js";\n');
  await mustFail(
    "retired module re-exported from a nested runtime.ts",
    ["check:owners"],
    `browser/${basename(nestedSeed)}/runtime.ts:1 loads proc/stub.ts`,
  );
  await rm(nestedSeed, { recursive: true });
  // An exemption covers one importer and the names it lists, and nothing else.
  const exempted = await seededMap({
    "Retired import exemptions": `| \`${seed}\` | \`vfs/kernel/index.ts\` | \`KernelProcessTable\` |`,
  });
  await writeFile(
    kernelSeed,
    'import type { KernelProcessTable } from "../kernel/index.js";\nexport type Probe = KernelProcessTable;\n',
  );
  await mustPass("an existing exemption for one retired name", ownersCheck(exempted));
  await writeFile(
    kernelSeed,
    'import { createKernelPipe, type KernelProcessTable } from "../kernel/index.js";\nexport type Probe = KernelProcessTable;\nexport const probe = createKernelPipe;\n',
  );
  await mustFail(
    "another retired name from the same importer",
    ownersCheck(exempted),
    `${seed}:1 loads createKernelPipe from vfs/kernel/index.ts`,
  );
  await writeFile(
    kernelSeed,
    'import type { KernelProcessTable } from "../kernel/index.js";\nexport type Probe = KernelProcessTable;\n',
  );
  await mustFail(
    "an exemption added in the same change as its import",
    ownersCheck(exempted, realMap),
    `retired import exemptions may only shrink; added: ${seed} imports KernelProcessTable from vfs/kernel/index.ts`,
  );
  await rm(kernelSeed);
  const stale = await seededMap({
    "Retired import exemptions": "| `proc/abi.ts` | `proc/stub.ts` | |",
  });
  await mustFail(
    "stale retired-import exemption",
    ownersCheck(stale),
    "exemption matches no retired load; remove it: proc/abi.ts imports proc/stub.ts",
  );
}

async function ownershipProbes(): Promise<void> {
  await retiredImportProbes();
  const seed = `vfs/worker/${basename(kernelSeed)}`;
  await writeFile(kernelSeed, 'export type { ProcessTable } from "../../proc/table.js";\n');
  await mustFail(
    "import from a caller the owners map does not allow",
    ["check:owners"],
    `${seed}:1 imports proc/table.ts`,
  );
  const recorded = await seededMap({
    "Known violations": `| \`${seed} imports proc/table.ts\` | \`procfs-from-owner\` |`,
  });
  await mustPass("a violation the comparison base already records", ownersCheck(recorded));
  await mustFail(
    "a violation recorded in the same change that adds it",
    ownersCheck(recorded, realMap),
    `known violations may only shrink; added: ${seed} imports proc/table.ts`,
  );
  await writeFile(kernelSeed, 'export type Probe = import("../../proc/table.js").ProcessTable;\n');
  await mustFail(
    "owner import through an inline import type",
    ["check:owners"],
    `${seed}:1 imports proc/table.ts`,
  );
  await writeFile(kernelSeed, "export class QualityProbeProcessTable {}\n");
  await mustPass(
    "a state name outside its owner is advisory",
    ["check:owners"],
    `advisory: ${seed}:1 declares QualityProbeProcessTable`,
  );
  await rm(kernelSeed);
  const missing = await seededMap({
    Owners: "| Probe | `proc/quality-probe-missing.ts` | | | |",
  });
  await mustFail(
    "owners map row naming a missing module",
    ownersCheck(missing),
    "proc/quality-probe-missing.ts does not exist",
  );
  const fixed = await seededMap({
    "Known violations": "| `proc/abi.ts imports proc/table.ts` | `tty-owner` |",
  });
  await mustFail(
    "known violation that no longer occurs",
    ownersCheck(fixed),
    "known violation no longer occurs; remove its row: proc/abi.ts imports proc/table.ts",
  );
}

function git(args: string[], env: Record<string, string> = {}): string {
  const result = Bun.spawnSync(["git"].concat(args), {
    cwd: repository,
    env: { ...process.env, ...env },
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** An unreferenced commit of HEAD's tree with `owners.md` replaced; never touches a ref. */
function commitWithMap(source: string): string {
  const env = { GIT_INDEX_FILE: join(directory, "index") };
  const blob = Bun.spawnSync(["git", "hash-object", "-w", "--stdin"], {
    cwd: repository,
    stdin: new TextEncoder().encode(source),
  });
  git(["read-tree", "HEAD"], env);
  const path = "docs/architecture/owners.md";
  git(["update-index", "--cacheinfo", `100644,${blob.stdout.toString().trim()},${path}`], env);
  const tree = git(["write-tree"], env);
  return git(["commit-tree", tree, "-p", "HEAD", "-m", "quality probe"]);
}

/** The comparison base read through Git, the path the gate takes without `--base-map`. */
async function gitBaseProbes(): Promise<void> {
  await mustFail(
    "a comparison base ref that does not exist",
    ["check:owners", "--base-ref", "refs/quality-probe/missing"],
    "comparison base refs/quality-probe/missing is not a commit",
  );
  // An exemptions row with one cell instead of three.
  const broken = await readFile(
    await seededMap({ "Retired import exemptions": "| `proc/abi.ts` |" }),
    "utf8",
  );
  await mustFail(
    "a comparison base map that does not parse",
    ["check:owners", "--base-ref", commitWithMap(broken)],
    "does not parse",
  );
  const first = git(["rev-list", "--max-parents=0", "HEAD"]).split("\n")[0]!;
  await mustPass("a comparison base from before the map existed", [
    "check:owners",
    "--base-ref",
    first,
  ]);
  const recorded = await seededMap({
    "Known violations": "| `proc/abi.ts imports proc/table.ts` | `tty-owner` |",
  });
  await mustFail(
    "a known violation added against the Git comparison base",
    [
      "check:owners",
      "--map",
      recorded,
      "--base-ref",
      commitWithMap(await readFile(realMap, "utf8")),
    ],
    "known violations may only shrink; added: proc/abi.ts imports proc/table.ts",
  );
}
