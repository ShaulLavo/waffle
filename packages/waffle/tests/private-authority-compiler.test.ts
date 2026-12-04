import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { scanAuthorityProject } from "../tooling/private-authority.ts";
import { liveTransportConstructorLines } from "../tooling/typescript-source.ts";

const root = resolve(import.meta.dir, "..");
const fixture = "tests/fixtures/private-authority-cases.ts";

const probes = [
  [
    "computedMethodKey",
    "function computedMethodKey() { return { [String(postMessage(0))](postMessage: unknown) {} }; }",
  ],
  [
    "namespaceExport",
    "function namespaceExport() { postMessage(0); } namespace Transport { export function postMessage(_value: number) {} }",
  ],
  [
    "redeclaredPort",
    "function redeclaredPort(source: MessagePort) { var port: MessagePort = source; { var port; } port.postMessage(0); }",
  ],
  [
    "guestWorkerHost",
    'function guestWorkerHost(host: import("../../thread/guest-worker.js").GuestWorkerHost, event: Parameters<typeof host.postMessage>[0]) { host.postMessage(event); }',
  ],
  [
    "satisfiesPort",
    "function satisfiesPort(port: MessagePort) { (port satisfies MessagePort).postMessage(0); }",
  ],
  [
    "constrainedPort",
    "function constrainedPort<T extends MessagePort>(port: T) { port.postMessage(0); }",
  ],
  [
    "mutablePortType",
    "function mutablePortType(port: unknown) { let x = port as MessagePort; x.postMessage(0); }",
  ],
  [
    "arrowBody",
    "function arrowBody(stream: Stream) { const callback = () => stream; callback.bind(null); }",
  ],
  [
    "parameterDefault",
    "function parameterDefault(stream: Stream) { const callback = (value = stream) => 0; callback.bind(null); }",
  ],
  [
    "reflectApplyAlias",
    "function reflectApplyAlias() { const apply = Reflect.apply; apply(self.postMessage, self, [0]); }",
  ],
  ["templateKey", "function templateKey() { self[`postMessage`](0); }"],
] as const;

async function scanProbe(source: string) {
  const path = resolve(root, fixture);
  const original = await Bun.file(path).text();
  return scanAuthorityProject(root, [fixture], false, (file) =>
    file === path ? original + "\n" + source : undefined,
  );
}

test("compiler transport and capture regressions", async () => {
  const findings = await scanProbe(probes.map(([, source]) => source).join("\n"));
  const scopes = findings.map((finding) => finding.scope);
  expect(
    probes
      .filter(([scope]) =>
        scopes.some((actual) => actual === scope || actual.startsWith(scope + ".")),
      )
      .map(([scope]) => scope),
  ).toEqual(probes.map(([scope]) => scope));
}, 20_000);

test("an erased ambient declaration leaves the live global send", async () => {
  const findings = await scanProbe(
    "declare function postMessage(value: number): void; function declaredGlobal() { postMessage(0); }",
  );
  expect(findings).toContainEqual(
    expect.objectContaining({
      scope: "declaredGlobal",
      rule: "authority-global",
      expression: "postMessage(0)",
    }),
  );
}, 20_000);

test("the transport scan resolves a const alias imported from another module", async () => {
  const path = resolve(root, fixture);
  const alias = resolve(root, "tests/fixtures/intrinsics.ts");
  const original = await Bun.file(path).text();
  const aliasSource = await Bun.file(alias).text();
  const overlays = new Map([
    [
      path,
      original +
        '\nimport { liveSend } from "./intrinsics.ts"; function importedLiveSend() { liveSend(0); }\n',
    ],
    [alias, aliasSource + "\nexport const liveSend = globalThis.postMessage;\n"],
  ]);
  const findings = await scanAuthorityProject(root, [fixture], false, (file) => overlays.get(file));
  expect(findings).toContainEqual(
    expect.objectContaining({
      scope: "importedLiveSend",
      rule: "authority-global",
      expression: "liveSend(0)",
    }),
  );
}, 20_000);

test("qualified MessageChannel construction uses the ambient constructor", () => {
  expect(
    liveTransportConstructorLines(
      "new globalThis.self.MessageChannel();",
      "packages/waffle/browser/shared-fs.ts",
    ),
  ).toEqual([1]);
  expect(
    liveTransportConstructorLines(
      "export {}; class MessageChannel {} new MessageChannel();",
      "packages/waffle/browser/shared-fs.ts",
    ),
  ).toEqual([]);
});
