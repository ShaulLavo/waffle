// Message operation sets: payloads that must reach the resolved send method and switch cases that
// must name a resolvable constant.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CheckOwnersOptions } from "../owners/check.ts";
import { ownersMustFail, ownersMustPass } from "./harness.ts";
import { minimalManifest, minimalProbeMap, seeded } from "./transport-fixtures.ts";
import type { ProbeWorkspace } from "./workspace.ts";

export async function messageProbes(workspace: ProbeWorkspace): Promise<void> {
  const { transportSeed } = workspace;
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
    workspace,
    `| Probe messages | \`${seeded(workspace)}/messages.ts\` \`ProbeMessage\` | \`${seeded(workspace)}/post.ts\` \`Sender.send\` | \`${seeded(workspace)}/receive.ts\` \`Receiver.handle\` |`,
  );
  const manifest = await minimalManifest(workspace, {
    "./probe-post": `./${seeded(workspace)}/post.ts`,
  });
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
    workspace,
    `| Probe messages | \`${seeded(workspace)}/messages.ts\` \`ProbeMessage\` | \`${seeded(workspace)}/post.ts\` \`Sender.sends\` | \`${seeded(workspace)}/receive.ts\` \`Receiver.handle\` |`,
  );
  await ownersMustFail(
    "a misspelled outbound message sender symbol",
    { mapPath: badSenderMap, baseMapPath: badSenderMap, manifestPath: manifest },
    "outbound sender Sender.sends not found",
  );
  const badHandlerMap = await minimalProbeMap(
    workspace,
    `| Probe messages | \`${seeded(workspace)}/messages.ts\` \`ProbeMessage\` | \`${seeded(workspace)}/post.ts\` \`Sender.send\` | \`${seeded(workspace)}/receive.ts\` \`Receiver.handles\` |`,
  );
  await ownersMustFail(
    "a misspelled message entry dispatcher symbol",
    { mapPath: badHandlerMap, baseMapPath: badHandlerMap, manifestPath: manifest },
    "entry dispatcher Receiver.handles not found",
  );
}
