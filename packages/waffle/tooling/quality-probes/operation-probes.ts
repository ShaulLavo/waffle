// Operation sets: each kind of set, then the map sections that declare them.
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ownersMustFail, ownersOptions, realMap } from "./harness.ts";
import { importProbes } from "./import-table-probes.ts";
import { messageProbes } from "./message-probes.ts";
import { opcodeProbes } from "./opcode-probes.ts";
import { runtimeImportProbes } from "./runtime-import-probes.ts";
import { seededMap, type ProbeWorkspace } from "./workspace.ts";

export async function operationProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory, ownersMap, transportSeed } = workspace;
  await opcodeProbes(workspace);
  await messageProbes(workspace);
  await importProbes(workspace);
  await runtimeImportProbes();
  await rm(transportSeed, { recursive: true });
  const added = await seededMap(workspace, {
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
