// Synthetic transport sources, owners maps and manifests the operation-set and parity probes seed.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { CheckOwnersOptions } from "../owners/check.ts";
import { realManifest, root } from "./harness.ts";
import type { ProbeWorkspace } from "./workspace.ts";

// A seeded transport: an opcode object, a client that encodes it, a dispatcher and a caller.
export function probeOperations(): string {
  return "export const ProbeOp = { A: 1, B: 2 };\n";
}

export function probeClient(): string {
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

export function probeHandler(body: string, extra = ""): string {
  return `import { ProbeOp } from "./operations.ts";\nexport function handle(op: number): number {\n${body}  return 0;\n}\n${extra}`;
}

export function caseOf(name: string): string {
  return `  switch (op) {\n    case ProbeOp.${name}:\n      return 1;\n  }\n`;
}

export function probeCaller(calls: string, client = "./client.ts"): string {
  return `import type { ProbeClient } from "${client}";\nexport function reach(client: ProbeClient): number {\n  return ${calls};\n}\n`;
}

export function seeded(workspace: ProbeWorkspace): string {
  return relative(root, workspace.transportSeed);
}

/** Writes a temporary package.json manifest with `extraExports` added to the real exports. */
export async function manifestWith(
  workspace: ProbeWorkspace,
  extraExports: Record<string, unknown>,
): Promise<string> {
  const { probeManifest } = workspace;
  const base = JSON.parse(await readFile(realManifest, "utf8")) as {
    exports: Record<string, unknown>;
  };
  const merged = { ...base, exports: { ...base.exports, ...extraExports } };
  await writeFile(probeManifest, JSON.stringify(merged, null, 2));
  return probeManifest;
}

/** Minimal valid owners map containing only one synthetic operation-set row. */
export async function minimalProbeMap(
  workspace: ProbeWorkspace,
  operationRow: string,
): Promise<string> {
  const { ownersMap } = workspace;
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
export async function minimalManifest(
  workspace: ProbeWorkspace,
  exportsField: Record<string, unknown>,
): Promise<string> {
  const { probeManifest } = workspace;
  await writeFile(
    probeManifest,
    JSON.stringify({ name: "@waffle-os/runtime", type: "module", exports: exportsField }, null, 2),
  );
  return probeManifest;
}

/** The owners check with a seeded transport and a projected manifest carrying `extraExports`. */
export async function seedTransport(
  workspace: ProbeWorkspace,
  handler: string,
  caller: string,
  extraExports: Record<string, unknown> = { "./probe-caller": `./${seeded(workspace)}/caller.ts` },
): Promise<CheckOwnersOptions> {
  const { transportSeed } = workspace;
  await mkdir(transportSeed, { recursive: true });
  await writeFile(join(transportSeed, "operations.ts"), probeOperations());
  await writeFile(join(transportSeed, "client.ts"), probeClient());
  await writeFile(join(transportSeed, "dispatch.ts"), handler);
  await writeFile(join(transportSeed, "caller.ts"), caller);
  const map = await minimalProbeMap(
    workspace,
    `| Probe | \`${seeded(workspace)}/operations.ts\` \`ProbeOp\` | \`${seeded(workspace)}/client.ts\` \`ProbeClient\` \`send\` | \`${seeded(workspace)}/dispatch.ts\` \`handle\` |`,
  );
  const manifest = await minimalManifest(workspace, extraExports);
  return { mapPath: map, baseMapPath: map, manifestPath: manifest };
}
