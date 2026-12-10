// Opcode operation sets: senders, handlers and which callers the runtime manifest really loads.
import { rm, writeFile } from "node:fs/promises";
import { basename, relative } from "node:path";
import { ownersMustFail, ownersMustPass, root } from "./harness.ts";
import { caseOf, probeCaller, probeHandler, seedTransport, seeded } from "./transport-fixtures.ts";
import type { ProbeWorkspace } from "./workspace.ts";

export async function opcodeProbes(workspace: ProbeWorkspace): Promise<void> {
  const { transportSeed, testingCaller } = workspace;
  const both = caseOf("A") + caseOf("B");
  const reachBoth = probeCaller("client.sendA() + client.sendB()");
  await ownersMustPass(
    "senders reached only through a value typed as the client",
    await seedTransport(workspace, probeHandler(both), reachBoth),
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
    await seedTransport(workspace, probeHandler(both), inferredAlias),
  );
  await ownersMustFail(
    "a sender with no handler",
    await seedTransport(workspace, probeHandler(caseOf("A")), reachBoth),
    "sends ProbeOp.B with no handler",
  );
  const debugOnly = probeHandler(both + "  console.log(ProbeOp.B);\n");
  await ownersMustFail(
    "a handler whose only other reference is not a sender",
    await seedTransport(workspace, debugOnly, probeCaller("client.sendA()")),
    "handles ProbeOp.B with no production sender",
  );
  await ownersMustFail(
    "a declared operation with no handler",
    await seedTransport(workspace, probeHandler(caseOf("A")), probeCaller("client.sendA()")),
    "ProbeOp.B is declared",
  );
  const guardSwitch = probeHandler(
    caseOf("A"),
    `function streamGuard(op: number): number {\n${caseOf("B")}  return 0;\n}\nvoid streamGuard;\n`,
  );
  await ownersMustFail(
    "a switch guard outside the named dispatch function",
    await seedTransport(workspace, guardSwitch, reachBoth),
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
    await seedTransport(workspace, probeHandler(both), wrongSlot),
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
    await seedTransport(workspace, probeHandler(both), "export {};\n", {}),
    "handles ProbeOp.A with no production sender",
  );
  await ownersMustFail(
    "a caller referenced only by a types-only export condition",
    await seedTransport(workspace, probeHandler(both), "export {};\n", {
      "./probe-types-only": { types: `./${testingRel}`, bun: `./${seeded(workspace)}/caller.ts` },
    }),
    "handles ProbeOp.A with no production sender",
  );
  await ownersMustFail(
    "a caller under a shadowed export condition after default",
    await seedTransport(workspace, probeHandler(both), "export {};\n", {
      "./probe-shadowed": { default: `./${seeded(workspace)}/caller.ts`, bun: `./${testingRel}` },
    }),
    "handles ProbeOp.A with no production sender",
  );
  const bareUrl = `export const asset = new URL("../../${testingRel}", import.meta.url);\n`;
  await ownersMustFail(
    "a caller referenced only by a bare asset URL",
    await seedTransport(workspace, probeHandler(both), bareUrl),
    "handles ProbeOp.A with no production sender",
  );
  await ownersMustPass(
    "a caller loaded through a runtime package export",
    await seedTransport(workspace, probeHandler(both), "export {};\n", {
      "./probe-runtime": { bun: `./${testingRel}` },
    }),
  );
  await ownersMustPass(
    "a caller loaded through a Node-only generated dist export",
    await seedTransport(workspace, probeHandler(both), "export {};\n", {
      "./probe-node": { node: `./dist/${testingRel.replace(/\.ts$/, ".js")}` },
    }),
  );
  await rm(testingCaller);
}
