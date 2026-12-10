// The disposable paths one probe run owns, created fresh and removed even when a gate fails or
// times out.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { realMap, repository, root } from "./harness.ts";

export interface ProbeWorkspace {
  /** The probe run's own directory under `tooling/`, inside the linted and type-checked tree. */
  readonly directory: string;
  readonly probe: string;
  /** A real test entry, so unused-export checks treat it as one. */
  readonly entry: string;
  readonly javascript: string;
  readonly site: string;
  readonly orphanWorker: string;
  /** A filesystem-kernel file: ownership probes need production paths. */
  readonly kernelSeed: string;
  /** A nested browser directory whose `runtime.ts` must not escape checks for the root one. */
  readonly nestedSeed: string;
  readonly ownersMap: string;
  /** A seeded transport directory for the operation-set probes. */
  readonly transportSeed: string;
  readonly testingCaller: string;
  readonly probeManifest: string;
}

export async function createProbeWorkspace(): Promise<ProbeWorkspace> {
  const directory = await mkdtemp(join(root, "tooling", "quality-probe-"));
  const name = basename(directory);
  const entry = join(root, "tests", `${name}.test.ts`);
  return {
    directory,
    probe: join(directory, "probe.ts"),
    entry,
    javascript: entry.replace(/\.ts$/, ".js"),
    site: join(repository, "site", "scripts", `${name}.ts`),
    orphanWorker: join(root, "tests", "fixtures", `${name}-worker.ts`),
    kernelSeed: join(root, "vfs", "worker", `${name}.ts`),
    nestedSeed: join(root, "browser", name),
    ownersMap: join(directory, "owners.md"),
    transportSeed: join(root, "vfs", `${name}-transport`),
    testingCaller: join(root, "testing", `${name}-caller.ts`),
    probeManifest: join(directory, "package.json"),
  };
}

export async function removeProbeWorkspace(workspace: ProbeWorkspace): Promise<void> {
  await rm(workspace.transportSeed, { recursive: true, force: true });
  await rm(workspace.testingCaller, { force: true });
  await rm(workspace.kernelSeed, { force: true });
  await rm(workspace.nestedSeed, { recursive: true, force: true });
  await rm(workspace.directory, { recursive: true, force: true });
  await rm(workspace.entry, { force: true });
  await rm(workspace.javascript, { force: true });
  await rm(workspace.site, { force: true });
  await rm(workspace.orphanWorker, { force: true });
}

/** Copies the owners map with rows added to the table under each heading. */
export async function seededMap(
  workspace: ProbeWorkspace,
  rows: Record<string, string>,
): Promise<string> {
  const lines = (await readFile(realMap, "utf8")).split("\n");
  for (const [heading, row] of Object.entries(rows)) {
    const section = lines.indexOf(`## ${heading}`);
    const separator = lines.findIndex(
      (line, index) => index > section && /^\|[\s:|-]+\|$/.test(line),
    );
    lines.splice(separator + 1, 0, row);
  }
  await writeFile(workspace.ownersMap, lines.join("\n"));
  return workspace.ownersMap;
}
