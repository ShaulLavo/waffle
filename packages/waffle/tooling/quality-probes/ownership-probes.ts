// The owners check: retired imports and their exemptions, caller rules, advisories and known
// violations, all seeded at production paths.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  mustFail,
  ownersCheck,
  ownersMustFail,
  ownersMustPass,
  ownersOptions,
  realMap,
} from "./harness.ts";
import { seededMap, type ProbeWorkspace } from "./workspace.ts";

async function retiredImportProbes(workspace: ProbeWorkspace): Promise<void> {
  const { kernelSeed, nestedSeed } = workspace;
  const seed = `vfs/worker/${basename(kernelSeed)}`;
  // Names no production module loads from these entries, retired only in this seeded map.
  const retired = await seededMap(workspace, {
    "Retired imports": [
      "| `vfs/kernel/process-table.ts` | `CreateProcessOptions` | `procfs-from-owner` |",
      "| `vfs/kernel/index.ts` | `SLOT_WORDS` | `procfs-from-owner` |",
    ].join("\n"),
  });
  // Each spelling resolves to vfs/kernel/process-table.ts.
  await writeFile(
    kernelSeed,
    'import type { CreateProcessOptions } from ".././/kernel/./process-table.js";\nexport type Probe = CreateProcessOptions;\n',
  );
  await mustFail(
    "retired name through another path spelling",
    ownersCheck(retired),
    `${seed}:1 loads CreateProcessOptions from vfs/kernel/process-table.ts`,
  );
  await writeFile(
    kernelSeed,
    'export const probe = () => import("../kernel/process-table.js");\n',
  );
  await ownersMustFail(
    "retired module through a literal dynamic import",
    ownersOptions(retired),
    `${seed}:1 loads CreateProcessOptions from vfs/kernel/process-table.ts`,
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
    'export type Probe = typeof import("../kernel/index.js").SLOT_WORDS;\n',
  );
  await ownersMustFail(
    "retired name through an inline import type",
    ownersOptions(retired),
    `${seed}:1 loads SLOT_WORDS from vfs/kernel/index.ts`,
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
  const exempted = await seededMap(workspace, {
    "Retired imports":
      "| `vfs/kernel/index.ts` | `SLOT_WORDS`, `slotTableByteLength` | `procfs-from-owner` |",
    "Retired import exemptions": `| \`${seed}\` | \`vfs/kernel/index.ts\` | \`SLOT_WORDS\` |`,
  });
  await writeFile(
    kernelSeed,
    'import { SLOT_WORDS } from "../kernel/index.js";\nexport const words = SLOT_WORDS;\n',
  );
  await ownersMustPass("an existing exemption for one retired name", ownersOptions(exempted));
  await writeFile(
    kernelSeed,
    'import { SLOT_WORDS, slotTableByteLength } from "../kernel/index.js";\nexport const words = SLOT_WORDS;\nexport const probe = slotTableByteLength;\n',
  );
  await ownersMustFail(
    "another retired name from the same importer",
    ownersOptions(exempted),
    `${seed}:1 loads slotTableByteLength from vfs/kernel/index.ts`,
  );
  await writeFile(
    kernelSeed,
    'import { SLOT_WORDS } from "../kernel/index.js";\nexport const words = SLOT_WORDS;\n',
  );
  await ownersMustFail(
    "an exemption added in the same change as its import",
    ownersOptions(exempted, realMap),
    `retired import exemptions may only shrink; added: ${seed} imports SLOT_WORDS from vfs/kernel/index.ts`,
  );
  await rm(kernelSeed);
  const stale = await seededMap(workspace, {
    "Retired import exemptions": "| `proc/abi.ts` | `proc/node-wasi.ts` | |",
  });
  await ownersMustFail(
    "stale retired-import exemption",
    ownersOptions(stale),
    "exemption matches no retired load; remove it: proc/abi.ts imports proc/node-wasi.ts",
  );
}

export async function ownershipProbes(workspace: ProbeWorkspace): Promise<void> {
  const { kernelSeed } = workspace;
  await retiredImportProbes(workspace);
  const seed = `vfs/worker/${basename(kernelSeed)}`;
  await writeFile(kernelSeed, 'export type { ProcessTable } from "../../proc/table.js";\n');
  await ownersMustFail(
    "import from a caller the owners map does not allow",
    {},
    `${seed}:1 imports proc/table.ts`,
  );
  const recorded = await seededMap(workspace, {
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
  const missing = await seededMap(workspace, {
    Owners: "| Probe | `proc/quality-probe-missing.ts` | | | |",
  });
  await ownersMustFail(
    "owners map row naming a missing module",
    ownersOptions(missing),
    "proc/quality-probe-missing.ts does not exist",
  );
  const fixed = await seededMap(workspace, {
    "Known violations": "| `proc/abi.ts imports proc/table.ts` | `tty-owner` |",
  });
  await ownersMustFail(
    "known violation that no longer occurs",
    ownersOptions(fixed),
    "known violation no longer occurs; remove its row: proc/abi.ts imports proc/table.ts",
  );
}
