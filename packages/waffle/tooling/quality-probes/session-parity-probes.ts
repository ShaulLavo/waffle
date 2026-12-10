// A reused owners session must report exactly what a cold check does, and a projected map and
// manifest exactly what the full ones do, across file mutations and resolution shifts.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { checkOwners, type CheckOwnersOptions } from "../owners/check.ts";
import { checkStopped, ownersOptions, ownersSession, realMap, root } from "./harness.ts";
import {
  caseOf,
  manifestWith,
  minimalManifest,
  minimalProbeMap,
  probeClient,
  probeHandler,
  probeOperations,
  seeded,
} from "./transport-fixtures.ts";
import { seededMap, type ProbeWorkspace } from "./workspace.ts";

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

async function fileMutationParityProbes(workspace: ProbeWorkspace): Promise<void> {
  const { kernelSeed } = workspace;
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
  workspace: ProbeWorkspace,
  extName: string,
  extFile: string,
  extDir: string,
): Promise<void> {
  const { kernelSeed } = workspace;
  const bareImport = `import type { Target } from "./${extName}";\nexport type Probe = Target;\n`;
  await mkdir(extDir, { recursive: true });
  await writeFile(join(extDir, "index.ts"), "export type Target = string;\n");
  const extMap = await seededMap(workspace, {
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

async function depResolutionAndManifestParityProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory, transportSeed } = workspace;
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
  const probeRow = `| Probe | \`${seeded(workspace)}/operations.ts\` \`ProbeOp\` | \`${seeded(workspace)}/client.ts\` \`ProbeClient\` \`send\` | \`${seeded(workspace)}/dispatch.ts\` \`handle\` |`;
  const fullMapPath = join(directory, "owners-full.md");
  await writeFile(
    fullMapPath,
    await readFile(await seededMap(workspace, { "Operation sets": probeRow }), "utf8"),
  );
  const fullReachableManifest = join(directory, "package-full.json");
  await writeFile(
    fullReachableManifest,
    await readFile(
      await manifestWith(workspace, { "./probe-caller": `./${seeded(workspace)}/caller.ts` }),
      "utf8",
    ),
  );
  const map = await minimalProbeMap(workspace, probeRow);
  const reachableManifest = await minimalManifest(workspace, {
    "./probe-caller": `./${seeded(workspace)}/caller.ts`,
  });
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

  const emptyProbeManifest = await minimalManifest(workspace, {});
  await assertOwnersParity(
    "changed manifest removing caller reachability",
    { mapPath: map, baseMapPath: map, manifestPath: emptyProbeManifest },
    1,
    "handles ProbeOp.A with no production sender",
  );
  const fullManifest = await manifestWith(workspace, {});
  await assertOwnersParity(
    "removed probe operation set",
    { mapPath: realMap, baseMapPath: realMap, manifestPath: fullManifest },
    0,
  );
}

/** Verifies reused-session diagnostics match a cold check across mutations, deletions and resolution shifts. */
export async function sessionParityProbes(workspace: ProbeWorkspace): Promise<void> {
  const { kernelSeed, transportSeed } = workspace;
  const extName = `${basename(transportSeed)}-ext`;
  const extBase = join(root, "vfs", "worker", extName);
  const extFile = `${extBase}.ts`;
  const extDir = extBase;
  try {
    await fileMutationParityProbes(workspace);
    await extensionlessResolutionParityProbes(workspace, extName, extFile, extDir);
    await depResolutionAndManifestParityProbes(workspace);
  } finally {
    await rm(extFile, { force: true });
    await rm(extDir, { recursive: true, force: true });
    await rm(transportSeed, { recursive: true, force: true });
    await rm(kernelSeed, { force: true });
  }
}
