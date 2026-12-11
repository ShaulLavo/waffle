import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createReadOnlyProgram } from "../tooling/private-authority-program.ts"
import { scanAuthorityProject } from "../tooling/private-authority.ts"
import { AUTHORITY_SCAN_HANG_CAP_MS } from "./helpers/authority-scan-cap.ts"
import { liveTransportConstructorLines } from "../tooling/typescript-source.ts"

const root = resolve(import.meta.dir, "..")
const fixture = "tests/fixtures/private-authority-cases.ts"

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
  ["optionalPort", "function optionalPort(port?: MessagePort) { port?.postMessage(0); }"],
  ["optionalElement", 'function optionalElement(port?: MessagePort) { port?.["postMessage"](0); }'],
  ["optionalCall", "function optionalCall(port?: MessagePort) { port?.postMessage?.(0); }"],
  [
    "privateBytes",
    "class privateBytes { readonly #bytes = new Int32ArrayConstructor(1); read() { return this.#bytes.buffer; } }",
  ],
  [
    "computedBinding",
    'function computedBinding() { const { ["postMessage"]: send } = self; send.call(self, 0); }',
  ],
  [
    "computedTemplateBinding",
    "function computedTemplateBinding() { const { [`postMessage`]: send } = self; send.call(self, 0); }",
  ],
  [
    "namedDeclaration",
    "function namedDeclaration(stream: Stream) { function callback() { return stream; } callback.bind(null); }",
  ],
  ["templateKey", "function templateKey() { self[`postMessage`](0); }"],
] as const

async function scanProbe(source: string) {
  const path = resolve(root, fixture)
  const original = await Bun.file(path).text()
  return scanAuthorityProject(root, [fixture], false, (file) =>
    file === path ? original + "\n" + source : undefined,
  )
}

test(
  "compiler transport and capture regressions",
  async () => {
    const local =
      "function safeNamedDeclaration() { function callback(stream: Stream) { return stream; } callback.bind(null); }"
    const source = probes
      .map<string>(([, probe]) => probe)
      .concat(local)
      .join("\n")
    const findings = await scanProbe(source)
    const scopes = findings.map((finding) => finding.scope)
    expect(
      probes
        .filter(([scope]) =>
          scopes.some((actual) => actual === scope || actual.startsWith(scope + ".")),
        )
        .map(([scope]) => scope),
    ).toEqual(probes.map(([scope]) => scope))
    expect(scopes).not.toContain("safeNamedDeclaration")
    expect(findings.filter((finding) => finding.scope.startsWith("privateBytes"))).toEqual([
      expect.objectContaining({ rule: "mutable-getter", expression: "this.#bytes.buffer" }),
    ])
    expect(findings.filter((finding) => finding.scope === "optionalPort")).toEqual([
      expect.objectContaining({ rule: "authority-global", expression: "port?.postMessage(0)" }),
    ])
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

test(
  "an erased ambient declaration leaves the live global send",
  async () => {
    const findings = await scanProbe(
      "declare function postMessage(value: number): void; function declaredGlobal() { postMessage(0); }",
    )
    expect(findings).toContainEqual(
      expect.objectContaining({
        scope: "declaredGlobal",
        rule: "authority-global",
        expression: "postMessage(0)",
      }),
    )
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

test(
  "the transport scan resolves a const alias imported from another module",
  async () => {
    const path = resolve(root, fixture)
    const alias = resolve(root, "tests/fixtures/intrinsics.ts")
    const original = await Bun.file(path).text()
    const aliasSource = await Bun.file(alias).text()
    const overlays = new Map([
      [
        path,
        original +
          '\nimport { liveSend } from "./intrinsics.ts"; function importedLiveSend() { liveSend(0); }\n',
      ],
      [alias, aliasSource + "\nexport const liveSend = globalThis.postMessage;\n"],
    ])
    const findings = await scanAuthorityProject(root, [fixture], false, (file) =>
      overlays.get(file),
    )
    expect(findings).toContainEqual(
      expect.objectContaining({
        scope: "importedLiveSend",
        rule: "authority-global",
        expression: "liveSend(0)",
      }),
    )
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

test(
  "the transport scan resolves a namespace member through a re-export",
  async () => {
    const path = resolve(root, fixture)
    const reexport = resolve(root, "tests/fixtures/intrinsics.ts")
    const origin = resolve(root, "tests/fixtures/shared-memory-platform.ts")
    const overlays = new Map([
      [
        path,
        (await Bun.file(path).text()) +
          '\nimport * as bridge from "./intrinsics.ts"; function namespaceSend() { bridge.liveSend(0); } function nestedNamespaceSend() { bridge.nested.liveSend(0); }\n',
      ],
      [
        reexport,
        (await Bun.file(reexport).text()) +
          '\nexport { liveSend } from "./shared-memory-platform.ts"; export * as nested from "./shared-memory-platform.ts";\n',
      ],
      [
        origin,
        (await Bun.file(origin).text()) + "\nexport const liveSend = globalThis.postMessage;\n",
      ],
    ])
    const findings = await scanAuthorityProject(root, [fixture], false, (file) =>
      overlays.get(file),
    )
    expect(findings.filter((finding) => finding.scope === "namespaceSend")).toEqual([
      expect.objectContaining({ rule: "authority-global", expression: "bridge.liveSend(0)" }),
    ])
    expect(findings.filter((finding) => finding.scope === "nestedNamespaceSend")).toEqual([
      expect.objectContaining({
        rule: "authority-global",
        expression: "bridge.nested.liveSend(0)",
      }),
    ])
  },
  AUTHORITY_SCAN_HANG_CAP_MS,
)

test("qualified MessageChannel construction uses the ambient constructor", () => {
  expect(
    liveTransportConstructorLines(
      "new globalThis.self.MessageChannel();",
      "packages/waffle/browser/shared-fs.ts",
    ),
  ).toEqual([1])
  expect(
    liveTransportConstructorLines(
      "export {}; class MessageChannel {} new MessageChannel();",
      "packages/waffle/browser/shared-fs.ts",
    ),
  ).toEqual([])
})

test("programs share a parsed file only under the same compiler options", async () => {
  const directory = await mkdtemp(join(tmpdir(), "waffle-authority-parse-"))
  try {
    // A script with no imports or exports binds differently in strict and sloppy mode.
    const script = join(directory, "script.ts")
    await writeFile(script, "{ function postMessage() {} }\npostMessage()\n")
    const strict = { noLib: true, strict: true }
    const sloppy = { noLib: true, strict: false }
    const first = createReadOnlyProgram([script], strict).getSourceFile(script)
    expect(first).toBeDefined()
    expect(createReadOnlyProgram([script], { ...strict }).getSourceFile(script)).toBe(first)
    expect(createReadOnlyProgram([script], sloppy).getSourceFile(script)).not.toBe(first)
    // A change to the file's text parses it again under the same options.
    await writeFile(script, "postMessage()\n")
    expect(createReadOnlyProgram([script], strict).getSourceFile(script)).not.toBe(first)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
