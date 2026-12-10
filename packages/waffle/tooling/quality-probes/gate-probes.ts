// Lint, type-check, format, unused-code and duplicate-code gates must fail on fresh synthetic
// sources that break them.
import { rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { mustFail, root } from "./harness.ts";
import type { ProbeWorkspace } from "./workspace.ts";

function cloneSource(name: string, salt: number): string {
  const steps = Array.from({ length: 14 }, (_, index) => {
    const shift = index + 1 + salt;
    return `  ${name}Value = Math.imul(${name}Value ^ (${name}Value >>> ${shift}), ${31 + index + salt});`;
  }).join("\n");
  return `export function ${name}(input: number): number {\n  let ${name}Value = input;\n${steps}\n  return ${name}Value;\n}\n`;
}

export async function gateProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory, probe, entry, javascript, site, orphanWorker } = workspace;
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
}
