// Host import tables checked against their documented index.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CheckOwnersOptions } from "../owners/check.ts";
import { mustFail, mustPass, ownersCheck, ownersMustFail, ownersMustPass } from "./harness.ts";
import { minimalManifest, minimalProbeMap, seeded } from "./transport-fixtures.ts";
import type { ProbeWorkspace } from "./workspace.ts";

/**
 * Single-file import-table probes use unique filenames in-process with a minimal probe map;
 * the re-exported helper positive/negative pair runs on the cold CLI path so Bun's module registry
 * reloads the changed helper fresh.
 */
export async function importProbes(workspace: ProbeWorkspace): Promise<void> {
  const { transportSeed } = workspace;
  await writeFile(join(transportSeed, "abi.md"), "- `probe_mod`: `a`, `b`\n");
  const table = "{ a: () => 0, b: () => 0 }";
  const emptyManifest = await minimalManifest(workspace, {});
  const inProcessImport = async (
    fileName: string,
    content: string,
  ): Promise<CheckOwnersOptions> => {
    await writeFile(join(transportSeed, fileName), content);
    const map = await minimalProbeMap(
      workspace,
      `| Probe imports | \`${seeded(workspace)}/abi.md\` \`probe_mod\` | \`${seeded(workspace)}/\` | \`${seeded(workspace)}/${fileName}\` \`probeImports\` |`,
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
    workspace,
    `| Probe imports | \`${seeded(workspace)}/abi.md\` \`probe_mod\` | \`${seeded(workspace)}/\` | \`${seeded(workspace)}/imports.ts\` \`probeImports\` |`,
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
