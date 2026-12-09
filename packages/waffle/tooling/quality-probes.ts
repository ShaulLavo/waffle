import {
  sharedReservationFindings,
  unaccountedSharedConstruction,
  unaccountedSharedMessage,
} from "./shared-reservations.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import type { FileSystem } from "../core/filesystem.ts";
import { Wasi } from "../core/wasi.ts";
import { retireCommandGroup } from "../scripts/owned-command.ts";
import { checkOwners, createOwnersSession, type CheckOwnersOptions } from "./owners/check.ts";
import {
  attributeProcBindings,
  linkedNames,
  runtimeImportHandlers,
  workerProcSnapshot,
} from "./owners/runtime-imports.ts";

const root = join(import.meta.dir, "..");
const repository = join(root, "../..");
const sharedFindings = sharedReservationFindings(root);
if (sharedFindings.length) throw new Error(unaccountedSharedMessage(sharedFindings));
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

function checkStopped(): void {
  if (stopped.signal.aborted) throw new Error("Quality probes interrupted");
}

async function runGate(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exit: number; output: string }> {
  checkStopped();
  const childEnv: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1", ...env };
  delete childEnv.STANDARDS_REPORT_DIR;
  const child = Bun.spawn([process.execPath, "run"].concat(args), {
    cwd: root,
    detached: true,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.any([AbortSignal.timeout(120_000), stopped.signal]),
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited.finally(() => retireCommandGroup(child.pid)),
  ]);
  checkStopped();
  return { exit, output: stdout + stderr };
}

const ownersSession = createOwnersSession();

function withEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides };
}

function assertOutcome(
  outcome: "failing" | "passing",
  label: string,
  exit: number,
  output: string,
  evidence: string,
): void {
  if ((exit === 0) !== (outcome === "passing") || !output.includes(evidence))
    throw new Error(`${label}: expected a ${outcome} gate mentioning ${evidence}\n${output}`);
  console.log(`PASS quality probe: ${label}`);
}

/** Runs a CLI gate subprocess and requires the expected outcome with `evidence` in its output. */
async function expectGate(
  outcome: "failing" | "passing",
  label: string,
  args: string[],
  evidence: string,
  env: Record<string, string>,
): Promise<void> {
  const { exit, output } = await runGate(args, env);
  assertOutcome(outcome, label, exit, output, evidence);
}

/** Runs `checkOwners` in-process with typed options and shared content-verified parse reuse. */
async function expectOwners(
  outcome: "failing" | "passing",
  label: string,
  options: CheckOwnersOptions,
  evidence = "",
): Promise<void> {
  checkStopped();
  const { exit, output } = await checkOwners({ ...options, session: ownersSession });
  checkStopped();
  assertOutcome(outcome, label, exit, output, evidence);
}

const mustFail = (
  label: string,
  args: string[],
  evidence: string,
  env: Record<string, string> = {},
) => expectGate("failing", label, args, evidence, env);

const mustPass = (label: string, args: string[], evidence = "", env: Record<string, string> = {}) =>
  expectGate("passing", label, args, evidence, env);

const ownersMustFail = (label: string, options: CheckOwnersOptions, evidence: string) =>
  expectOwners("failing", label, options, evidence);

const ownersMustPass = (label: string, options: CheckOwnersOptions = {}, evidence = "") =>
  expectOwners("passing", label, options, evidence);

function ownersOptions(mapPath: string, baseMapPath = mapPath): CheckOwnersOptions {
  return { mapPath, baseMapPath };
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
const orphanWorker = join(root, "tests", "fixtures", `${basename(directory)}-worker.ts`);
// Ownership probes need production paths: a filesystem-kernel file and a nested browser directory.
const kernelSeed = join(root, "vfs", "worker", `${basename(directory)}.ts`);
// A nested directory whose `runtime.ts` must not escape checks meant for the root `runtime.ts`.
const nestedSeed = join(root, "browser", basename(directory));
const ownersMap = join(directory, "owners.md");
// A seeded transport directory for the operation-set probes.
const transportSeed = join(root, "vfs", `${basename(directory)}-transport`);
const testingCaller = join(root, "testing", `${basename(directory)}-caller.ts`);
const probeManifest = join(directory, "package.json");
const realMap = join(repository, "docs", "architecture", "owners.md");
const realManifest = join(root, "package.json");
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
  await writeFile(orphanWorker, "export {};\n");
  await mustFail("orphaned worker fixture", ["unused"], relative(root, orphanWorker));
  await rm(orphanWorker);
  await writeFile(entry, "export const unusedEntryExport = 1;\n");
  await mustFail("unused export in a real test entry", ["unused"], "unusedEntryExport");
  await rm(entry);
  await writeFile(probe, cloneSource("qualityOriginal", 0));
  await writeFile(join(directory, "copy.ts"), cloneSource("qualityOriginal", 0));
  await mustFail("new exact clone", ["duplicates"], "has no baseline entry");
  await writeFile(join(directory, "copy.ts"), cloneSource("qualityRenamed", 3));
  await mustFail("new structural clone", ["duplicates"], "has no baseline entry");
  await mustFail(
    "rejected duplicate scope override",
    ["duplicates", "--pattern", "**/*.quality-never"],
    "rejected argument",
  );
  await ownershipProbes();
  await gitBaseProbes();
  await operationProbes();
  await sessionParityProbes();
} finally {
  await rm(transportSeed, { recursive: true, force: true });
  await rm(testingCaller, { force: true });
  await rm(kernelSeed, { force: true });
  await rm(nestedSeed, { recursive: true, force: true });
  await rm(directory, { recursive: true, force: true });
  await rm(entry, { force: true });
  await rm(javascript, { force: true });
  await rm(site, { force: true });
  await rm(orphanWorker, { force: true });
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
checkStopped();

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
  await ownersMustFail(
    "retired module through a literal dynamic import",
    {},
    `${seed}:1 loads KernelProcessTable from vfs/kernel/process-table.ts`,
  );
  await writeFile(
    kernelSeed,
    'export const probe = () => import("../../pr\\u006fc/node-wasi.js");\n',
  );
  await ownersMustFail(
    "retired module through an escaped dynamic import literal",
    {},
    `${seed}:1 loads proc/node-wasi.ts`,
  );
  await writeFile(
    kernelSeed,
    'export type Probe = import("../kernel/index.js").KernelProcessTable;\n',
  );
  await ownersMustFail(
    "retired name through an inline import type",
    {},
    `${seed}:1 loads KernelProcessTable from vfs/kernel/index.ts`,
  );
  await rm(kernelSeed);
  await mkdir(nestedSeed);
  await writeFile(join(nestedSeed, "runtime.ts"), 'export * from "../../proc/node-wasi.js";\n');
  await ownersMustFail(
    "retired module re-exported from a nested runtime.ts",
    {},
    `browser/${basename(nestedSeed)}/runtime.ts:1 loads proc/node-wasi.ts`,
  );
  await rm(nestedSeed, { recursive: true });
  // An exemption covers one importer and the names it lists, and nothing else.
  const exempted = await seededMap({
    "Retired imports": "| `vfs/kernel/index.ts` | `slotTableByteLength` | `procfs-from-owner` |",
    "Retired import exemptions": `| \`${seed}\` | \`vfs/kernel/index.ts\` | \`KernelProcessTable\` |`,
  });
  await writeFile(
    kernelSeed,
    'import type { KernelProcessTable } from "../kernel/index.js";\nexport type Probe = KernelProcessTable;\n',
  );
  await ownersMustPass("an existing exemption for one retired name", ownersOptions(exempted));
  await writeFile(
    kernelSeed,
    'import { slotTableByteLength, type KernelProcessTable } from "../kernel/index.js";\nexport type Probe = KernelProcessTable;\nexport const probe = slotTableByteLength;\n',
  );
  await ownersMustFail(
    "another retired name from the same importer",
    ownersOptions(exempted),
    `${seed}:1 loads slotTableByteLength from vfs/kernel/index.ts`,
  );
  await writeFile(
    kernelSeed,
    'import type { KernelProcessTable } from "../kernel/index.js";\nexport type Probe = KernelProcessTable;\n',
  );
  await ownersMustFail(
    "an exemption added in the same change as its import",
    ownersOptions(exempted, realMap),
    `retired import exemptions may only shrink; added: ${seed} imports KernelProcessTable from vfs/kernel/index.ts`,
  );
  await rm(kernelSeed);
  const stale = await seededMap({
    "Retired import exemptions": "| `proc/abi.ts` | `proc/node-wasi.ts` | |",
  });
  await ownersMustFail(
    "stale retired-import exemption",
    ownersOptions(stale),
    "exemption matches no retired load; remove it: proc/abi.ts imports proc/node-wasi.ts",
  );
}

async function ownershipProbes(): Promise<void> {
  await retiredImportProbes();
  const seed = `vfs/worker/${basename(kernelSeed)}`;
  await writeFile(kernelSeed, 'export type { ProcessTable } from "../../proc/table.js";\n');
  await ownersMustFail(
    "import from a caller the owners map does not allow",
    {},
    `${seed}:1 imports proc/table.ts`,
  );
  const recorded = await seededMap({
    "Known violations": `| \`${seed} imports proc/table.ts\` | \`procfs-from-owner\` |`,
  });
  await ownersMustPass("a violation the comparison base already records", ownersOptions(recorded));
  await ownersMustFail(
    "a violation recorded in the same change that adds it",
    ownersOptions(recorded, realMap),
    `known violations may only shrink; added: ${seed} imports proc/table.ts`,
  );
  await writeFile(kernelSeed, 'export type Probe = import("../../proc/table.js").ProcessTable;\n');
  await ownersMustFail(
    "owner import through an inline import type",
    {},
    `${seed}:1 imports proc/table.ts`,
  );
  await writeFile(kernelSeed, "export class QualityProbeProcessTable {}\n");
  await ownersMustPass(
    "a state name outside its owner is advisory",
    {},
    `advisory: ${seed}:1 declares QualityProbeProcessTable`,
  );
  await rm(kernelSeed);
  const missing = await seededMap({
    Owners: "| Probe | `proc/quality-probe-missing.ts` | | | |",
  });
  await ownersMustFail(
    "owners map row naming a missing module",
    ownersOptions(missing),
    "proc/quality-probe-missing.ts does not exist",
  );
  const fixed = await seededMap({
    "Known violations": "| `proc/abi.ts imports proc/table.ts` | `tty-owner` |",
  });
  await ownersMustFail(
    "known violation that no longer occurs",
    ownersOptions(fixed),
    "known violation no longer occurs; remove its row: proc/abi.ts imports proc/table.ts",
  );
}

// The Git-backed comparison probes use a disposable repository inside the probe directory, with
// a fixed identity and no user or system configuration, so they need nothing from the checkout:
// not its history, its depth or its Git identity, and they add no objects to it.
function fixtureEnv(): Record<string, string> {
  return {
    GIT_DIR: join(directory, "base.git"),
    GIT_INDEX_FILE: join(directory, "base.index"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Quality Probe",
    GIT_AUTHOR_EMAIL: "probe@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Quality Probe",
    GIT_COMMITTER_EMAIL: "probe@example.invalid",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
}

function fixtureGit(args: string[], stdin?: string): string {
  const result = Bun.spawnSync(["git"].concat(args), {
    cwd: directory,
    env: { ...process.env, ...fixtureEnv() },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A fixture commit whose tree holds `owners.md` at its path, or only a placeholder file. */
function fixtureCommit(map: string | undefined): string {
  fixtureGit(["read-tree", "--empty"]);
  const path = map === undefined ? "README.md" : "docs/architecture/owners.md";
  const blob = fixtureGit(["hash-object", "-w", "--stdin"], map ?? "No owners map yet.\n");
  fixtureGit(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
  return fixtureGit(["commit-tree", fixtureGit(["write-tree"]), "-m", "quality probe base"]);
}

/** The comparison base read through Git, the path the gate takes without `--base-map`. */
async function gitBaseProbes(): Promise<void> {
  fixtureGit(["init", "--quiet", "--bare", join(directory, "base.git")]);
  const env = fixtureEnv();
  const processEnv = withEnv(env);
  await ownersMustFail(
    "a comparison base ref that does not exist",
    { baseRef: "refs/quality-probe/missing", env: processEnv },
    "comparison base refs/quality-probe/missing is not a commit",
  );
  // An exemptions row with one cell instead of three.
  const broken = await readFile(
    await seededMap({ "Retired import exemptions": "| `proc/abi.ts` |" }),
    "utf8",
  );
  await ownersMustFail(
    "a comparison base map that does not parse",
    { baseRef: fixtureCommit(broken), env: processEnv },
    "does not parse",
  );
  // Subprocess case whose success requires the fixture GIT_DIR (this commit only exists there).
  await mustPass(
    "a comparison base commit without the map",
    ["check:owners", "--base-ref", fixtureCommit(undefined)],
    "",
    env,
  );
  const base = fixtureCommit(await readFile(realMap, "utf8"));
  await ownersMustPass("a comparison base with today's map", { baseRef: base, env: processEnv });
  fixtureGit(["update-ref", "HEAD", base]);
  fixtureGit(["update-ref", "refs/remotes/origin/main", base]);
  const defaultBaseOverrides = { ...env, GITHUB_BASE_REF: "", GITHUB_ACTIONS: "" };
  await mustPass(
    "the default Git comparison base through the CLI",
    ["check:owners"],
    "",
    defaultBaseOverrides,
  );
  await ownersMustPass("the default Git comparison base in-process", {
    env: withEnv(defaultBaseOverrides),
  });
  const recorded = await seededMap({
    "Known violations": "| `proc/abi.ts imports proc/table.ts` | `tty-owner` |",
  });
  await ownersMustFail(
    "a known violation added against the Git comparison base",
    { mapPath: recorded, baseRef: base, env: processEnv },
    "known violations may only shrink; added: proc/abi.ts imports proc/table.ts",
  );
}

// A seeded transport: an opcode object, a client that encodes it, a dispatcher and a caller.
function probeOperations(): string {
  return "export const ProbeOp = { A: 1, B: 2 };\n";
}

function probeClient(): string {
  return [
    'import { ProbeOp } from "./operations.ts";',
    "export class ProbeClient {",
    "  private send(op: number, flags = 0): number {",
    "    return op + flags;",
    "  }",
    "  invoke(op: number, flags = 0): number {",
    "    return this.send(op, flags);",
    "  }",
    "  sendA(): number {",
    "    return this.send(ProbeOp.A);",
    "  }",
    "  sendB(): number {",
    "    return this.send(ProbeOp.B);",
    "  }",
    "}",
    "",
  ].join("\n");
}

function probeHandler(body: string, extra = ""): string {
  return `import { ProbeOp } from "./operations.ts";\nexport function handle(op: number): number {\n${body}  return 0;\n}\n${extra}`;
}

function caseOf(name: string): string {
  return `  switch (op) {\n    case ProbeOp.${name}:\n      return 1;\n  }\n`;
}

function probeCaller(calls: string, client = "./client.ts"): string {
  return `import type { ProbeClient } from "${client}";\nexport function reach(client: ProbeClient): number {\n  return ${calls};\n}\n`;
}

function seeded(): string {
  return relative(root, transportSeed);
}

/** Writes a temporary package.json manifest with `extraExports` added to the real exports. */
async function manifestWith(extraExports: Record<string, unknown>): Promise<string> {
  const base = JSON.parse(await readFile(realManifest, "utf8")) as {
    exports: Record<string, unknown>;
  };
  const merged = { ...base, exports: { ...base.exports, ...extraExports } };
  await writeFile(probeManifest, JSON.stringify(merged, null, 2));
  return probeManifest;
}

/** Minimal valid owners map containing only one synthetic operation-set row. */
async function minimalProbeMap(operationRow: string): Promise<string> {
  const markdown = [
    "## Parties",
    "| Party | Files |",
    "| --- | --- |",
    "",
    "## Owners",
    "| Concept | Owner | Callers | State | Change |",
    "| --- | --- | --- | --- | --- |",
    "",
    "## Changes",
    "| Change | Effect |",
    "| --- | --- |",
    "",
    "## Retired imports",
    "| Entry | Names | Change |",
    "| --- | --- | --- |",
    "",
    "## Retired import exemptions",
    "| Importer | Entry | Names |",
    "| --- | --- | --- |",
    "",
    "## Operation sets",
    "| Operations | Declared | Senders | Handlers |",
    "| --- | --- | --- | --- |",
    operationRow,
    "",
    "## Known violations",
    "| Violation | Change |",
    "| --- | --- |",
    "",
    "## Operation violations",
    "| Violation | Change |",
    "| --- | --- |",
    "",
  ].join("\n");
  await writeFile(ownersMap, markdown);
  return ownersMap;
}

/** Writes a minimal manifest carrying only the synthetic probe's export conditions. */
async function minimalManifest(exportsField: Record<string, unknown>): Promise<string> {
  await writeFile(
    probeManifest,
    JSON.stringify({ name: "@waffle-os/runtime", type: "module", exports: exportsField }, null, 2),
  );
  return probeManifest;
}

/** The owners check with a seeded transport and a projected manifest carrying `extraExports`. */
async function seedTransport(
  handler: string,
  caller: string,
  extraExports: Record<string, unknown> = { "./probe-caller": `./${seeded()}/caller.ts` },
): Promise<CheckOwnersOptions> {
  await mkdir(transportSeed, { recursive: true });
  await writeFile(join(transportSeed, "operations.ts"), probeOperations());
  await writeFile(join(transportSeed, "client.ts"), probeClient());
  await writeFile(join(transportSeed, "dispatch.ts"), handler);
  await writeFile(join(transportSeed, "caller.ts"), caller);
  const map = await minimalProbeMap(
    `| Probe | \`${seeded()}/operations.ts\` \`ProbeOp\` | \`${seeded()}/client.ts\` \`ProbeClient\` \`send\` | \`${seeded()}/dispatch.ts\` \`handle\` |`,
  );
  const manifest = await minimalManifest(extraExports);
  return { mapPath: map, baseMapPath: map, manifestPath: manifest };
}

async function opcodeProbes(): Promise<void> {
  const both = caseOf("A") + caseOf("B");
  const reachBoth = probeCaller("client.sendA() + client.sendB()");
  await ownersMustPass(
    "senders reached only through a value typed as the client",
    await seedTransport(probeHandler(both), reachBoth),
  );
  const inferredAlias = [
    'import type { ProbeClient } from "./client.ts";',
    "export function reach(client: ProbeClient): number {",
    "  const alias = client;",
    "  return alias.sendA() + alias.sendB();",
    "}",
    "",
  ].join("\n");
  await ownersMustPass(
    "senders reached through an inferred local alias of the client",
    await seedTransport(probeHandler(both), inferredAlias),
  );
  await ownersMustFail(
    "a sender with no handler",
    await seedTransport(probeHandler(caseOf("A")), reachBoth),
    "sends ProbeOp.B with no handler",
  );
  const debugOnly = probeHandler(both + "  console.log(ProbeOp.B);\n");
  await ownersMustFail(
    "a handler whose only other reference is not a sender",
    await seedTransport(debugOnly, probeCaller("client.sendA()")),
    "handles ProbeOp.B with no production sender",
  );
  await ownersMustFail(
    "a declared operation with no handler",
    await seedTransport(probeHandler(caseOf("A")), probeCaller("client.sendA()")),
    "ProbeOp.B is declared",
  );
  const guardSwitch = probeHandler(
    caseOf("A"),
    `function streamGuard(op: number): number {\n${caseOf("B")}  return 0;\n}\nvoid streamGuard;\n`,
  );
  await ownersMustFail(
    "a switch guard outside the named dispatch function",
    await seedTransport(guardSwitch, reachBoth),
    "ProbeOp.B is declared",
  );
  const wrongSlot = [
    'import { ProbeOp } from "./operations.ts";',
    'import type { ProbeClient } from "./client.ts";',
    "export function reach(client: ProbeClient): number {",
    "  return client.sendA() + client.invoke(0, ProbeOp.B);",
    "}",
    "",
  ].join("\n");
  await ownersMustFail(
    "an opcode passed in the flags slot instead of the opcode slot",
    await seedTransport(probeHandler(both), wrongSlot),
    "handles ProbeOp.B with no production sender",
  );
  // Placement does not decide: only resolved runtime manifest exports and real Worker entries load code.
  const testingRel = relative(root, testingCaller);
  await writeFile(
    testingCaller,
    probeCaller("client.sendA() + client.sendB()", `../vfs/${basename(transportSeed)}/client.ts`),
  );
  await ownersMustFail(
    "a caller no runtime export loads",
    await seedTransport(probeHandler(both), "export {};\n", {}),
    "handles ProbeOp.A with no production sender",
  );
  await ownersMustFail(
    "a caller referenced only by a types-only export condition",
    await seedTransport(probeHandler(both), "export {};\n", {
      "./probe-types-only": { types: `./${testingRel}`, bun: `./${seeded()}/caller.ts` },
    }),
    "handles ProbeOp.A with no production sender",
  );
  await ownersMustFail(
    "a caller under a shadowed export condition after default",
    await seedTransport(probeHandler(both), "export {};\n", {
      "./probe-shadowed": { default: `./${seeded()}/caller.ts`, bun: `./${testingRel}` },
    }),
    "handles ProbeOp.A with no production sender",
  );
  const bareUrl = `export const asset = new URL("../../${testingRel}", import.meta.url);\n`;
  await ownersMustFail(
    "a caller referenced only by a bare asset URL",
    await seedTransport(probeHandler(both), bareUrl),
    "handles ProbeOp.A with no production sender",
  );
  await ownersMustPass(
    "a caller loaded through a runtime package export",
    await seedTransport(probeHandler(both), "export {};\n", {
      "./probe-runtime": { bun: `./${testingRel}` },
    }),
  );
  await ownersMustPass(
    "a caller loaded through a Node-only generated dist export",
    await seedTransport(probeHandler(both), "export {};\n", {
      "./probe-node": { node: `./dist/${testingRel.replace(/\.ts$/, ".js")}` },
    }),
  );
  await rm(testingCaller);
}

async function messageProbes(): Promise<void> {
  await writeFile(
    join(transportSeed, "messages.ts"),
    'export type ProbeMessage = { readonly type: "a" } | { readonly type: "b" } | { readonly type: "c" };\n',
  );
  const receiveFile = join(transportSeed, "receive.ts");
  const fullReceiver = [
    'import type { ProbeMessage } from "./messages.ts";',
    "export class Receiver {",
    "  private readonly known = new Set<number>([1]);",
    "  handle(message: ProbeMessage): number {",
    "    switch (message.type) {",
    '      case "a":',
    "        return 1;",
    '      case "b":',
    "        return this.known.size;",
    '      case "c":',
    "        return 3;",
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");
  await writeFile(receiveFile, fullReceiver);
  const postFile = join(transportSeed, "post.ts");
  const senderPrefix = [
    'import type { ProbeMessage } from "./messages.ts";',
    'const b = { type: "b" } as const;',
    'const c = { type: "c" as const };',
    "function dropUnsent(_message: ProbeMessage): void {}",
    "export class Sender {",
    "  send(_message: ProbeMessage): void {}",
    "  run(): void {",
  ];
  await writeFile(
    postFile,
    senderPrefix
      .concat([
        '    this.send({ type: "a" });',
        "    this.send(b);",
        "    this.send(c);",
        "  }",
        "}",
        "",
      ])
      .join("\n"),
  );
  const map = await minimalProbeMap(
    `| Probe messages | \`${seeded()}/messages.ts\` \`ProbeMessage\` | \`${seeded()}/post.ts\` \`Sender.send\` | \`${seeded()}/receive.ts\` \`Receiver.handle\` |`,
  );
  const manifest = await minimalManifest({ "./probe-post": `./${seeded()}/post.ts` });
  const messageOpts: CheckOwnersOptions = {
    mapPath: map,
    baseMapPath: map,
    manifestPath: manifest,
  };
  await ownersMustPass("a message payload bound to a local `as const` value and sent", messageOpts);
  await writeFile(
    postFile,
    senderPrefix
      .concat([
        '    this.send({ type: "a" });',
        "    console.log(b);",
        "    this.send(c);",
        "  }",
        "}",
        "",
      ])
      .join("\n"),
  );
  await ownersMustFail(
    "a message payload only logged and never passed to the resolved send method",
    messageOpts,
    "handles ProbeMessage.b with no production sender",
  );
  await writeFile(
    postFile,
    senderPrefix
      .concat([
        '    this.send({ type: "a" });',
        "    dropUnsent(b);",
        "    this.send(c);",
        "  }",
        "}",
        "",
      ])
      .join("\n"),
  );
  await ownersMustFail(
    "a message payload passed only to a typed non-sender helper",
    messageOpts,
    "handles ProbeMessage.b with no production sender",
  );
  await writeFile(
    postFile,
    senderPrefix
      .concat([
        "    function send(message: ProbeMessage): void {",
        "      dropUnsent(message);",
        "    }",
        '    this.send({ type: "a" });',
        "    send(b);",
        "    this.send(c);",
        "  }",
        "}",
        "",
      ])
      .join("\n"),
  );
  await ownersMustFail(
    "a same-named local discard helper replacing the resolved send method",
    messageOpts,
    "handles ProbeMessage.b with no production sender",
  );
  await writeFile(
    postFile,
    senderPrefix
      .concat([
        '    this.send({ type: "a" });',
        "    this.send(b);",
        "    this.send(c);",
        "  }",
        "}",
        "",
      ])
      .join("\n"),
  );
  await writeFile(
    receiveFile,
    [
      'import type { ProbeMessage } from "./messages.ts";',
      "export class Receiver {",
      "  private readonly known = new Set<number>([1]);",
      "  handle(message: ProbeMessage): number {",
      '    if (message.type === "b" && !this.known.has(1)) return 0;',
      "    switch (message.type) {",
      '      case "a":',
      "        return 1;",
      '      case "c":',
      "        return 3;",
      "    }",
      "    return 0;",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await ownersMustFail(
    "an early-return guard standing in for a removed message case",
    messageOpts,
    "ProbeMessage.b is declared",
  );
  await writeFile(
    receiveFile,
    [
      'import type { ProbeMessage } from "./messages.ts";',
      "export class Receiver {",
      "  private readonly known = new Set<number>([1]);",
      "  handle(message: ProbeMessage): void {",
      "    switch (message.type) {",
      '      case "a":',
      "        this.known.add(2);",
      "        return;",
      '      case "b":',
      "        if (!this.known.has(1)) return;",
      "        return;",
      '      case "c":',
      "        this.known.add(3);",
      "    }",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await ownersMustFail(
    "a guard-only switch case with no action",
    messageOpts,
    "ProbeMessage.b is declared",
  );
  await writeFile(
    receiveFile,
    [
      'import type { ProbeMessage } from "./messages.ts";',
      "export class Receiver {",
      "  private readonly known = new Set<number>([1]);",
      "  handle(message: ProbeMessage): void {",
      "    switch (message.type) {",
      '      case "a":',
      "        this.known.add(2);",
      "        return;",
      '      case "b":',
      "        if (!this.known.has(1)) return undefined;",
      "        return;",
      '      case "c":',
      "        this.known.add(3);",
      "    }",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await ownersMustFail(
    "a guard-only switch case returning undefined explicitly",
    messageOpts,
    "ProbeMessage.b is declared",
  );
  const labelsFile = join(transportSeed, "labels.ts");
  const frozenLabels = 'export const Labels = Object.freeze({ A: "a", B: "b", C: "c" });\n';
  const labelReceiver = (b: string, extraImports = "") =>
    [
      'import type { ProbeMessage } from "./messages.ts";',
      `import { Labels${extraImports} } from "./labels.ts";`,
      "export class Receiver {",
      "  private readonly known = new Set<number>([1]);",
      "  private readonly table = Labels;",
      "  private state: 'running' | 'stopped' = 'running';",
      "  handle(message: ProbeMessage, key: 'x' = 'x'): number {",
      "    const Table = { x: Labels };",
      "    switch (message.type) {",
      "      case Labels.A:",
      "        return 1;",
      `      case ${b}:`,
      "        return this.known.size + (key === 'x' && this.state === 'running' ? 0 : Table.x.A.length);",
      "      case Labels.C:",
      "        return 3;",
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
  const labelCase = async (declarations: string, label: string, extraImports = "") => {
    await writeFile(labelsFile, declarations);
    await writeFile(receiveFile, labelReceiver(label, extraImports));
  };
  const stateTable =
    'export const ByState = Object.freeze({ running: Object.freeze({ B: "b" }), stopped: Object.freeze({ B: "b" }) });\n';
  await labelCase(frozenLabels, "Labels.B");
  await ownersMustPass("message cases named by a frozen constant table", messageOpts);
  await labelCase(frozenLabels, 'Labels["B"]');
  await ownersMustPass("message cases named by a frozen table's string key", messageOpts);
  await labelCase('export const Labels = { A: "a", B: "b", C: "c" } as const;\n', "Labels.B");
  await ownersMustPass("message cases named by an `as const` constant table", messageOpts);
  const unresolved: readonly (readonly [string, string, string, string])[] = [
    [
      "state-keyed nested table member",
      frozenLabels + stateTable,
      "ByState[this.state].B",
      ", ByState",
    ],
    ["key-computed table member", frozenLabels, "Table[key].B", ""],
    ["table reached through this", frozenLabels, "this.table.B", ""],
    ["computed member of a table", frozenLabels, "Labels[key as 'B']", ""],
    ["optional-chained table member", frozenLabels, "Labels?.B", ""],
    ["reassignable table", frozenLabels.replace("const", "let"), "Labels.B", ""],
    [
      "table whose literal is overwritten by a spread",
      'export const Other = { B: "x" };\nexport const Labels = Object.freeze({ A: "a", B: "b", C: "c", ...Other });\n',
      "Labels.B",
      "",
    ],
    ["unfrozen table", 'export const Labels = { A: "a", B: "b", C: "c" };\n', "Labels.B", ""],
  ];
  for (const [name, declarations, label, extraImports] of unresolved) {
    await labelCase(declarations, label, extraImports);
    await ownersMustFail(
      `a message case named by a ${name}`,
      messageOpts,
      "ProbeMessage.b is declared",
    );
  }
  await rm(labelsFile);
  await writeFile(receiveFile, fullReceiver);
  const badSenderMap = await minimalProbeMap(
    `| Probe messages | \`${seeded()}/messages.ts\` \`ProbeMessage\` | \`${seeded()}/post.ts\` \`Sender.sends\` | \`${seeded()}/receive.ts\` \`Receiver.handle\` |`,
  );
  await ownersMustFail(
    "a misspelled outbound message sender symbol",
    { mapPath: badSenderMap, baseMapPath: badSenderMap, manifestPath: manifest },
    "outbound sender Sender.sends not found",
  );
  const badHandlerMap = await minimalProbeMap(
    `| Probe messages | \`${seeded()}/messages.ts\` \`ProbeMessage\` | \`${seeded()}/post.ts\` \`Sender.send\` | \`${seeded()}/receive.ts\` \`Receiver.handles\` |`,
  );
  await ownersMustFail(
    "a misspelled message entry dispatcher symbol",
    { mapPath: badHandlerMap, baseMapPath: badHandlerMap, manifestPath: manifest },
    "entry dispatcher Receiver.handles not found",
  );
}

async function runtimeImportProbes(): Promise<void> {
  checkStopped();
  const documented = ["signal", "signal_mask", "fd_kind", "spawn"];
  const standalone = await workerProcSnapshot(false, documented);
  checkStopped();
  const managed = await workerProcSnapshot(true, documented);
  checkStopped();
  const liveSites = attributeProcBindings(managed, standalone.afterLinked, documented);
  const hasSite = (sites: readonly { name: string; at: string }[], name: string, at: string) =>
    sites.some((site) => site.name === name && site.at === at);
  if (
    !hasSite(liveSites, "signal", "browser/worker.ts") ||
    hasSite(liveSites, "signal", "proc/abi.ts") ||
    !hasSite(liveSites, "signal_mask", "browser/worker.ts") ||
    hasSite(liveSites, "signal_mask", "proc/abi.ts") ||
    !hasSite(liveSites, "fd_kind", "browser/worker.ts") ||
    !hasSite(liveSites, "fd_kind", "proc/abi.ts") ||
    !hasSite(liveSites, "spawn", "proc/abi.ts")
  )
    throw new Error(
      "runtime_proc bootstrap snapshot did not attribute live signal/fd_kind/spawn bindings",
    );
  console.log("PASS quality probe: live runtime_proc managed replacement attribution");

  const missingStandaloneMask = new Set(standalone.afterLinked);
  missingStandaloneMask.delete("signal_mask");
  const missingStandaloneSites = attributeProcBindings(managed, missingStandaloneMask, documented);
  if (hasSite(missingStandaloneSites, "signal_mask", "browser/worker.ts"))
    throw new Error(
      "runtime_proc credited browser/worker.ts when standalone signal_mask was missing",
    );
  console.log("PASS quality probe: missing standalone runtime_proc.signal_mask rejected");

  const skippedFdKindAfter = new Map(managed.afterBindings);
  skippedFdKindAfter.set("fd_kind", managed.beforeBindings.get("fd_kind"));
  const skippedFdKindSites = attributeProcBindings(
    { ...managed, afterBindings: skippedFdKindAfter },
    standalone.afterLinked,
    documented,
  );
  if (hasSite(skippedFdKindSites, "fd_kind", "proc/abi.ts"))
    throw new Error("runtime_proc credited proc/abi.ts when fd_kind binding was not replaced");
  console.log("PASS quality probe: skipped runtime_proc.fd_kind managed replacement rejected");

  const skippedSpawnLinked = new Set(managed.afterLinked);
  skippedSpawnLinked.delete("spawn");
  const skippedSpawnSites = attributeProcBindings(
    { ...managed, afterLinked: skippedSpawnLinked },
    standalone.afterLinked,
    documented,
  );
  if (skippedSpawnSites.some((site) => site.name === "spawn"))
    throw new Error("runtime_proc credited a handler when managed spawn was not linked");
  console.log("PASS quality probe: skipped runtime_proc.spawn managed binding rejected");

  const emptyShmWasi = new Wasi({
    args: [],
    env: {},
    fs: { preopen: () => 0, retain: () => {} } as unknown as FileSystem,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    namespaces: { runtime_shm: {} },
  });
  if (linkedNames(emptyShmWasi, "runtime_shm", ["parallelism"]).length !== 0)
    throw new Error("runtime_shm linked parallelism against an empty guest-facing namespace");
  console.log("PASS quality probe: empty runtime_shm guest namespace rejected");

  const nonCallableShmWasi = new Wasi({
    args: [],
    env: {},
    fs: { preopen: () => 0, retain: () => {} } as unknown as FileSystem,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    namespaces: { runtime_shm: { parallelism: 0 as unknown as WebAssembly.ImportValue } },
  });
  if (linkedNames(nonCallableShmWasi, "runtime_shm", ["parallelism"]).length !== 0)
    throw new Error("runtime_shm accepted non-callable parallelism: 0 as a function import");
  console.log("PASS quality probe: non-callable runtime_shm value rejected at instantiation");

  checkStopped();
  const liveShm = await runtimeImportHandlers(
    "runtime_shm",
    ["group/member.ts"],
    ["imports"],
    ["parallelism"],
  );
  if (!hasSite(liveShm, "parallelism", "group/member.ts"))
    throw new Error("runtime_shm Worker/Wasi probe did not link parallelism");
  console.log("PASS quality probe: live runtime_shm Worker/Wasi namespace linking");
}

/**
 * Single-file import-table probes use unique filenames in-process with a minimal probe map;
 * the re-exported helper positive/negative pair runs on the cold CLI path so Bun's module registry
 * reloads the changed helper fresh.
 */
async function importProbes(): Promise<void> {
  await writeFile(join(transportSeed, "abi.md"), "- `probe_mod`: `a`, `b`\n");
  const table = "{ a: () => 0, b: () => 0 }";
  const emptyManifest = await minimalManifest({});
  const inProcessImport = async (
    fileName: string,
    content: string,
  ): Promise<CheckOwnersOptions> => {
    await writeFile(join(transportSeed, fileName), content);
    const map = await minimalProbeMap(
      `| Probe imports | \`${seeded()}/abi.md\` \`probe_mod\` | \`${seeded()}/\` | \`${seeded()}/${fileName}\` \`probeImports\` |`,
    );
    return { mapPath: map, baseMapPath: map, manifestPath: emptyManifest };
  };

  await ownersMustPass(
    "one import table that matches its index",
    await inProcessImport(
      "imports-1.ts",
      `export const probeImports: Record<string, () => number> = ${table};\n`,
    ),
  );
  await ownersMustFail(
    "an import key deleted after the table literal",
    await inProcessImport(
      "imports-2.ts",
      `export const probeImports: Record<string, () => number> = ${table};\ndelete probeImports.b;\n`,
    ),
    "probe_mod.b is declared",
  );
  await ownersMustFail(
    "an undocumented import key assigned through a local alias",
    await inProcessImport(
      "imports-3.ts",
      `export const probeImports: Record<string, () => number> = ${table};\nconst alias = probeImports;\nalias.c = () => 0;\n`,
    ),
    "handles probe_mod.c, which",
  );
  await ownersMustFail(
    "an undocumented import key added with Object.assign",
    await inProcessImport(
      "imports-4.ts",
      `export const probeImports: Record<string, () => number> = ${table};\nObject.assign(probeImports, { c: () => 0 });\n`,
    ),
    "handles probe_mod.c, which",
  );
  await ownersMustFail(
    "a second conditional import table in the same file",
    await inProcessImport(
      "imports-5.ts",
      `export function bind(flag: boolean) {\n  const probeImports = flag ? ${table} : ${table};\n  return probeImports;\n}\n`,
    ),
    "probe_mod.a is handled at",
  );

  const cliMap = await minimalProbeMap(
    `| Probe imports | \`${seeded()}/abi.md\` \`probe_mod\` | \`${seeded()}/\` | \`${seeded()}/imports.ts\` \`probeImports\` |`,
  );
  const cliArgs = ownersCheck(cliMap).concat(["--manifest", emptyManifest]);
  const imports = join(transportSeed, "imports.ts");
  const tableFile = join(transportSeed, "table.ts");
  await writeFile(tableFile, `export const table: Record<string, () => number> = ${table};\n`);
  await writeFile(imports, 'export { table as probeImports } from "./table.ts";\n');
  await mustPass("an import table re-exported from a helper module", cliArgs);
  await writeFile(
    tableFile,
    "export const table: Record<string, () => number> = { a: () => 0 };\n",
  );
  await mustFail(
    "a changed table imported by an unchanged handler",
    cliArgs,
    "probe_mod.b is declared",
  );
}

async function operationProbes(): Promise<void> {
  await opcodeProbes();
  await messageProbes();
  await importProbes();
  await runtimeImportProbes();
  await rm(transportSeed, { recursive: true });
  const added = await seededMap({
    "Operation violations": "| `VfsOpcode.PROBE has no production sender` | `tty-owner` |",
  });
  await ownersMustFail(
    "an operation violation recorded in the same change",
    ownersOptions(added, realMap),
    "operation violations may only shrink; added: VfsOpcode.PROBE has no production sender",
  );
  const lines = (await readFile(realMap, "utf8")).split("\n");
  const setsStart = lines.indexOf("## Operation sets");
  const knownStart = lines.indexOf("## Known violations");
  const violationsStart = lines.indexOf("## Operation violations");
  const stripped = lines
    .slice(0, setsStart)
    .concat(lines.slice(knownStart, violationsStart))
    .join("\n");
  await writeFile(ownersMap, stripped);
  await ownersMustFail(
    "operation sections removed from the current map",
    ownersOptions(ownersMap, ownersMap),
    'missing section "## Operation sets"',
  );
  const preAdoptionMap = join(directory, "pre-adoption-owners.md");
  await writeFile(preAdoptionMap, stripped);
  const withoutControl = lines
    .filter((line) => !line.startsWith("| Owner control messages "))
    .join("\n");
  await writeFile(ownersMap, withoutControl);
  await ownersMustFail(
    "a required operation set removed against a pre-adoption base",
    ownersOptions(ownersMap, preAdoptionMap),
    'operation set "Owner control messages" (OwnerControlMessage) was removed',
  );
  const misspelled = lines
    .map((line) => line.replace("`OwnerControlMessage`", "`OwnerControlMessages`"))
    .join("\n");
  await writeFile(ownersMap, misspelled);
  await ownersMustFail(
    "a misspelled operation declaration symbol",
    ownersOptions(ownersMap, realMap),
    "does not declare OwnerControlMessages",
  );
}

async function assertOwnersParity(
  label: string,
  options: CheckOwnersOptions,
  expectedExit?: number,
  evidence = "",
): Promise<void> {
  checkStopped();
  const reused = await checkOwners({ ...options, session: ownersSession });
  checkStopped();
  const fresh = await checkOwners(options);
  checkStopped();
  const same =
    reused.exit === fresh.exit &&
    reused.summary === fresh.summary &&
    JSON.stringify(reused.advisories) === JSON.stringify(fresh.advisories) &&
    JSON.stringify(reused.failures) === JSON.stringify(fresh.failures);
  if (!same)
    throw new Error(
      `${label}: reused session differed from fresh check\nreused:\n${reused.output}\nfresh:\n${fresh.output}`,
    );
  if (expectedExit !== undefined && reused.exit !== expectedExit)
    throw new Error(
      `${label}: expected exit ${expectedExit}, got ${reused.exit}\n${reused.output}`,
    );
  if (evidence && !reused.output.includes(evidence))
    throw new Error(`${label}: expected output mentioning ${evidence}\n${reused.output}`);
  console.log(`PASS quality probe: parity (${label})`);
}

async function assertProjectionParity(
  label: string,
  projectedOptions: CheckOwnersOptions,
  fullOptions: CheckOwnersOptions,
  expectedExit: number,
  evidence = "",
): Promise<readonly string[]> {
  checkStopped();
  const projected = await checkOwners({ ...projectedOptions, session: ownersSession });
  checkStopped();
  const full = await checkOwners({ ...fullOptions, session: ownersSession });
  checkStopped();
  const same =
    projected.exit === full.exit &&
    JSON.stringify(projected.failures) === JSON.stringify(full.failures);
  if (!same)
    throw new Error(
      `${label}: projected check differed from full check\nprojected:\n${projected.output}\nfull:\n${full.output}`,
    );
  if (projected.exit !== expectedExit)
    throw new Error(
      `${label}: expected exit ${expectedExit}, got ${projected.exit}\n${projected.output}`,
    );
  if (evidence && !projected.output.includes(evidence))
    throw new Error(`${label}: expected output mentioning ${evidence}\n${projected.output}`);
  console.log(`PASS quality probe: projection parity (${label})`);
  return projected.failures;
}

async function fileMutationParityProbes(): Promise<void> {
  await writeFile(
    kernelSeed,
    'import type { KernelProcessTable } from "../kernel/process-table.js";\nexport type Probe = KernelProcessTable;\n',
  );
  await assertOwnersParity("same-path violation write", {}, 1, "loads KernelProcessTable");
  await writeFile(kernelSeed, "export const clean = 1;\n");
  await assertOwnersParity("same-path overwrite to clean", {}, 0);
  await rm(kernelSeed);
  await assertOwnersParity("deleted file", {}, 0);
  await writeFile(kernelSeed, 'export type { ProcessTable } from "../../proc/table.js";\n');
  await assertOwnersParity("recreated file with caller violation", {}, 1, "imports proc/table.ts");
}

async function extensionlessResolutionParityProbes(
  extName: string,
  extFile: string,
  extDir: string,
): Promise<void> {
  const bareImport = `import type { Target } from "./${extName}";\nexport type Probe = Target;\n`;
  await mkdir(extDir, { recursive: true });
  await writeFile(join(extDir, "index.ts"), "export type Target = string;\n");
  const extMap = await seededMap({
    "Retired imports": `| \`vfs/worker/${extName}/index.ts\` | | \`tty-owner\` |`,
  });
  await writeFile(extFile, "export type Target = number;\n");
  await writeFile(kernelSeed, bareImport);
  await assertOwnersParity(
    "byte-identical importer resolving file target",
    ownersOptions(extMap),
    0,
  );
  await rm(extFile);
  await assertOwnersParity(
    "byte-identical importer resolving directory index target",
    ownersOptions(extMap),
    1,
    `loads vfs/worker/${extName}/index.ts`,
  );
  await writeFile(extFile, "export type Target = number;\n");
  await assertOwnersParity(
    "byte-identical importer after re-adding sibling file target",
    ownersOptions(extMap),
    0,
  );
  await rm(extFile);
  await rm(kernelSeed);
}

async function depResolutionAndManifestParityProbes(): Promise<void> {
  const depDir = join(transportSeed, "node_modules", "probe-dep");
  const modeDir = join(transportSeed, "node_modules", "mode-dep");
  const condDir = join(transportSeed, "node_modules", "cond-dep");
  await mkdir(depDir, { recursive: true });
  await mkdir(modeDir, { recursive: true });
  await mkdir(condDir, { recursive: true });
  await writeFile(join(transportSeed, "operations.ts"), probeOperations());
  await writeFile(join(transportSeed, "client.ts"), probeClient());
  await writeFile(join(transportSeed, "dispatch.ts"), probeHandler(caseOf("A") + caseOf("B")));
  await writeFile(
    join(depDir, "a.d.ts"),
    'export type { ProbeClient as DepClient } from "../../client.ts";\n',
  );
  await writeFile(
    join(depDir, "b.d.ts"),
    "export interface DepClient { sendA(): number; sendB(): number; }\n",
  );
  await writeFile(
    join(depDir, "package.json"),
    JSON.stringify({ name: "probe-dep", types: "./a.d.ts" }),
  );
  await writeFile(
    join(transportSeed, "caller.ts"),
    'import type { DepClient } from "probe-dep";\nexport function reach(client: DepClient): number {\n  return client.sendA() + client.sendB();\n}\n',
  );
  const probeRow = `| Probe | \`${seeded()}/operations.ts\` \`ProbeOp\` | \`${seeded()}/client.ts\` \`ProbeClient\` \`send\` | \`${seeded()}/dispatch.ts\` \`handle\` |`;
  const fullMapPath = join(directory, "owners-full.md");
  await writeFile(
    fullMapPath,
    await readFile(await seededMap({ "Operation sets": probeRow }), "utf8"),
  );
  const fullReachableManifest = join(directory, "package-full.json");
  await writeFile(
    fullReachableManifest,
    await readFile(await manifestWith({ "./probe-caller": `./${seeded()}/caller.ts` }), "utf8"),
  );
  const map = await minimalProbeMap(probeRow);
  const reachableManifest = await minimalManifest({ "./probe-caller": `./${seeded()}/caller.ts` });
  await assertOwnersParity(
    "byte-identical importer with dep types -> ProbeClient",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    0,
  );
  await writeFile(
    join(depDir, "package.json"),
    JSON.stringify({ name: "probe-dep", types: "./b.d.ts" }),
  );
  await assertOwnersParity(
    "byte-identical importer after dep package.json types flip",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    1,
    "handles ProbeOp.A with no production sender",
  );

  // Byte-identical `.d.ts` switching implied module format (`module` -> `commonjs`) across `import`/`require` conditions.
  await writeFile(
    join(condDir, "esm.d.ts"),
    'export type { ProbeClient as CondClient } from "../../client.ts";\n',
  );
  await writeFile(
    join(condDir, "cjs.d.ts"),
    "export interface CondClient { sendA(): number; sendB(): number; }\n",
  );
  await writeFile(
    join(condDir, "package.json"),
    JSON.stringify({
      name: "cond-dep",
      exports: { ".": { import: "./esm.d.ts", require: "./cjs.d.ts" } },
    }),
  );
  await writeFile(
    join(modeDir, "index.d.ts"),
    'export type { CondClient as DepClient } from "cond-dep";\n',
  );
  await writeFile(
    join(modeDir, "package.json"),
    JSON.stringify({ name: "mode-dep", type: "module", types: "./index.d.ts" }),
  );
  await writeFile(
    join(transportSeed, "caller.ts"),
    'import type { DepClient } from "mode-dep";\nexport function reach(client: DepClient): number {\n  return client.sendA() + client.sendB();\n}\n',
  );
  await assertOwnersParity(
    "byte-identical dependency in ESM resolution mode",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    0,
  );
  await assertProjectionParity(
    "projected vs full map/manifest under ESM export condition",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    { mapPath: fullMapPath, baseMapPath: realMap, manifestPath: fullReachableManifest },
    0,
  );
  await writeFile(
    join(modeDir, "package.json"),
    JSON.stringify({ name: "mode-dep", type: "commonjs", types: "./index.d.ts" }),
  );
  await assertOwnersParity(
    "byte-identical dependency switched to CommonJS resolution mode",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    1,
    "handles ProbeOp.A with no production sender",
  );
  await assertProjectionParity(
    "projected vs full map/manifest under CommonJS export condition",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    { mapPath: fullMapPath, baseMapPath: realMap, manifestPath: fullReachableManifest },
    1,
    "handles ProbeOp.A with no production sender",
  );

  // Restore the passing dependency, verify UTF-16LE BOM decoding matches the default compiler host,
  // then remove caller reachability from the manifest.
  await writeFile(
    join(modeDir, "package.json"),
    JSON.stringify({ name: "mode-dep", type: "module", types: "./index.d.ts" }),
  );
  const utf16Declaration = 'export type { CondClient as DepClient } from "cond-dep";\n';
  await writeFile(
    join(modeDir, "index.d.ts"),
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Declaration, "utf16le")]),
  );
  await assertOwnersParity(
    "restored reachable dependency encoded as UTF-16LE with BOM",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    0,
  );

  // Ambient-global receiver parity control: no import of client.ts in caller.ts.
  await writeFile(
    join(transportSeed, "ambient-global.d.ts"),
    'import type { ProbeClient } from "./client.ts";\ndeclare global {\n  var qualityProbeGlobalClient: ProbeClient;\n}\nexport {};\n',
  );
  await writeFile(
    join(transportSeed, "caller.ts"),
    '/// <reference path="./ambient-global.d.ts" />\nexport function reach(): number {\n  return qualityProbeGlobalClient.sendA() + qualityProbeGlobalClient.sendB();\n}\n',
  );
  await assertOwnersParity(
    "reachable caller with ambient global ProbeClient receiver",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    0,
  );

  // UTF-16LE BOM call-site parity control: the file containing the calls itself is UTF-16LE.
  const utf16Caller =
    'import type { ProbeClient } from "./client.ts";\nexport function reach(client: ProbeClient): number {\n  return client.sendA() + client.sendB();\n}\n';
  await writeFile(
    join(transportSeed, "caller.ts"),
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Caller, "utf16le")]),
  );
  await assertOwnersParity(
    "reachable caller call site encoded as UTF-16LE with BOM",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    0,
  );

  // Chained-call diagnostic-order parity control: `client.early(ProbeOp.A).late(ProbeOp.B)` shares
  // `node.pos`, and pre-order AST traversal visits outer `late` before inner `early`.
  await writeFile(
    join(transportSeed, "client.ts"),
    [
      'import { ProbeOp } from "./operations.ts";',
      "export class ProbeClient {",
      "  private send(op: ProbeOp): void { void op; }",
      "  early(op: ProbeOp): this { this.send(op); return this; }",
      "  late(op: ProbeOp): this { this.send(op); return this; }",
      "}",
      "",
    ].join("\n"),
  );
  await writeFile(join(transportSeed, "dispatch.ts"), probeHandler(""));
  await writeFile(
    join(transportSeed, "caller.ts"),
    [
      'import { ProbeOp } from "./operations.ts";',
      'import type { ProbeClient } from "./client.ts";',
      "export function reach(client: ProbeClient): ProbeClient {",
      "  return client.early(ProbeOp.A).late(ProbeOp.B);",
      "}",
      "",
    ].join("\n"),
  );
  const chainedFailures = await assertProjectionParity(
    "chained client calls preserve pre-order diagnostic ordering across projected and full inputs",
    { mapPath: map, baseMapPath: map, manifestPath: reachableManifest },
    { mapPath: fullMapPath, baseMapPath: realMap, manifestPath: fullReachableManifest },
    1,
    "sends ProbeOp.B with no handler",
  );
  const lateIndex = chainedFailures.findIndex((line) =>
    line.includes("sends ProbeOp.B with no handler"),
  );
  const earlyIndex = chainedFailures.findIndex((line) =>
    line.includes("sends ProbeOp.A with no handler"),
  );
  if (lateIndex === -1 || earlyIndex === -1 || lateIndex >= earlyIndex)
    throw new Error(
      `chained call diagnostic order regressed (expected ProbeOp.B before ProbeOp.A):\n${chainedFailures.join("\n")}`,
    );
  await writeFile(join(transportSeed, "client.ts"), probeClient());
  await writeFile(join(transportSeed, "dispatch.ts"), probeHandler(caseOf("A") + caseOf("B")));

  const emptyProbeManifest = await minimalManifest({});
  await assertOwnersParity(
    "changed manifest removing caller reachability",
    { mapPath: map, baseMapPath: map, manifestPath: emptyProbeManifest },
    1,
    "handles ProbeOp.A with no production sender",
  );
  const fullManifest = await manifestWith({});
  await assertOwnersParity(
    "removed probe operation set",
    { mapPath: realMap, baseMapPath: realMap, manifestPath: fullManifest },
    0,
  );
}

/** Verifies reused-session diagnostics match a cold check across mutations, deletions and resolution shifts. */
async function sessionParityProbes(): Promise<void> {
  const extName = `${basename(transportSeed)}-ext`;
  const extBase = join(root, "vfs", "worker", extName);
  const extFile = `${extBase}.ts`;
  const extDir = extBase;
  try {
    await fileMutationParityProbes();
    await extensionlessResolutionParityProbes(extName, extFile, extDir);
    await depResolutionAndManifestParityProbes();
  } finally {
    await rm(extFile, { force: true });
    await rm(extDir, { recursive: true, force: true });
    await rm(transportSeed, { recursive: true, force: true });
    await rm(kernelSeed, { force: true });
  }
}
