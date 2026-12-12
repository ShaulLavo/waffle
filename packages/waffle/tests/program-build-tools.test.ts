import { expectTypeOf, setDefaultTimeout, test } from "bun:test"
import type { PreparedReceipt } from "#prepared-receipt"
import type { PreparedReceipt as PublicReceipt } from "@waffle-os/runtime/programs"
import type { WafflifyProcessOperation } from "../../../tools/program-preparation.ts"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createDeterministicTarGz } from "../../../tools/tar-gz.ts"
import { hasSysrootOutputs, wasiSysrootOutputs } from "../../../tools/wasi-libc-install.ts"
import { packageProgramTools, programToolSources } from "../tooling/program-tools-package"
import { SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const packageRoot = resolve(import.meta.dir, "..")
const repository = resolve(packageRoot, "../..")

test("repository tools, packaged tools and public companions share the same receipt type", () => {
  expectTypeOf<WafflifyProcessOperation["receipt"]>().toEqualTypeOf<PreparedReceipt>()
  expectTypeOf<PreparedReceipt>().toEqualTypeOf<PublicReceipt>()
})

const consumer = `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  wasiTarget, wasiBuildConfiguration, wasiSysrootCommand,
  wasiCargoEnvironment, wasiBuildEnvironment, verifyWasiGuest, functionNames,
  type WasiBuildRecipe, type WasiGuestVerification, loadWafflifyPreparation, validateProgramDerivation,
  type ProgramPreparation, type WafflifyProcessOperation,
} from "@waffle-os/runtime/tooling";
const entry = import.meta.resolve("@waffle-os/runtime/tooling");
assert.ok(entry.endsWith(process.env.EXPECTED_ENTRY_SUFFIX ?? "missing"), entry);
const root = resolve("fixture-" + process.env.RUNTIME);
const waffle = resolve(root, "selected-waffle");
const sdk = resolve(root, "sdk");
mkdirSync(resolve(waffle, "scripts"), { recursive: true });
mkdirSync(sdk, { recursive: true });
writeFileSync(resolve(sdk, "VERSION"), "34.0\\nwasi-libc: 2e6fb9d8ee0c\\n");
const pinJson = readFileSync(resolve("node_modules/@waffle-os/runtime/scripts/wasi-libc.json"), "utf8");
writeFileSync(resolve(waffle, "scripts/wasi-libc.json"), pinJson);
const outputs = ${JSON.stringify(wasiSysrootOutputs())};
const builderLines = ['set -eu', '[ "$1" = --target ] && [ "$2" = wasm32-wasip1 ] && shift 2'].concat(
  outputs.map((rel) => 'mkdir -p "$(dirname "$1/' + rel + '")" && printf ' + (rel.endsWith('/libc.a') ? 'fixture' : 'ok') + ' > "$1/' + rel + '"'),
  ['mkdir -p "$1/share/wasm32-wasip1" && printf ' + JSON.stringify(outputs.join("\\n") + "\\n") + ' > "$1/share/wasm32-wasip1/sysroot-outputs.txt"'],
);
writeFileSync(resolve(waffle, "scripts/build-wasi-libc.sh"), builderLines.join("\\n") + "\\n");
const recipe: WasiBuildRecipe = {
  root, waffle, env: { ...process.env, WASI_SDK_PATH: sdk, RUSTFLAGS: "discard" },
};
assert.equal(wasiTarget, "wasm32-wasip1");
const config = wasiBuildConfiguration(recipe);
assert.equal(config.builder, resolve(waffle, "scripts/build-wasi-libc.sh"));
assert.equal(config.identity, createHash("sha256").update(sdk)
  .update(readFileSync(resolve(sdk, "VERSION")))
  .update(readFileSync(config.builder))
  .update(readFileSync(resolve(waffle, "scripts/wasi-libc.json")))
  .update(wasiTarget)
  .digest("hex"));
assert.equal(existsSync(config.sysroot), false);
assert.equal(wasiCargoEnvironment(recipe, "target").RUSTFLAGS, undefined);
const [command, args] = wasiSysrootCommand(recipe);
assert.equal(command, "flock");
assert.equal(args.at(-1), waffle);
assert.equal(args.at(-2), root);
const env = wasiBuildEnvironment(recipe, "target");
assert.equal(env.CARGO_TARGET_DIR, resolve(root, "target"));
assert.ok(env.CARGO_ENCODED_RUSTFLAGS?.includes("--max-memory=268435456"));
assert.equal(readFileSync(resolve(config.sysroot, "lib/wasm32-wasip1/libc.a"), "utf8"), "fixture");
const updatedPin = { ...JSON.parse(pinJson), tag: "waffle-v0.1.99" };
writeFileSync(resolve(waffle, "scripts/wasi-libc.json"), JSON.stringify(updatedPin, null, 2) + "\\n");
assert.notEqual(wasiBuildConfiguration(recipe).identity, config.identity);
const header = [0, 97, 115, 109, 1, 0, 0, 0];
const custom = (payload: number[]) => [0, payload.length + 5, 4, 110, 97, 109, 101].concat(payload);
const module = (sections: number[]) => new WebAssembly.Module(Uint8Array.from(header.concat(sections)));
const names: Map<string, number> = functionNames(module(custom([1, 7, 2, 0, 1, 97, 7, 1, 98])
  .concat(custom([0, 2, 1, 120]), custom([1, 4, 1, 9, 1, 97]))));
assert.deepEqual(Array.from(names), [["a", 9], ["b", 7]]);
assert.equal(functionNames(module([])).size, 0);
assert.throws(() => functionNames(module(custom([1, 4, 1, 0, 2, 97]))), /truncated/);
const guest = resolve(root, "capped.wasm");
const bytes = Uint8Array.from(header.concat([5, 5, 1, 1, 1, 128, 32]));
writeFileSync(guest, bytes);
const verification: WasiGuestVerification = { sdk, filesystemAdapter: "fixture::wasi" };
verifyWasiGuest(guest, verification);
writeFileSync(guest, Uint8Array.from(header.concat([5, 3, 1, 0, 1])));
assert.throws(() => verifyWasiGuest(guest, verification), /unshared maximum/);
const directory = resolve("node_modules/@waffle-os/runtime", process.env.RUNTIME === "node" ? "dist/tooling/program" : "tooling/program");
const extension = process.env.RUNTIME === "node" ? ".js" : ".ts";
const derivation = await import(pathToFileURL(resolve(directory, "program-derivation" + extension)).href);
const optimizer = await import(pathToFileURL(resolve(directory, "program-optimize" + extension)).href);
const sources = derivation.transformationSourceIdentity();
const provenance = derivation.transformationProvenance();
assert.equal(provenance.commit, process.env.TRANSFORMER_COMMIT);
assert.deepEqual(sources, {
  buildToolsSha256: createHash("sha256").update(readFileSync(resolve(directory, "program-build-tools.ts"))).digest("hex"),
  optimizerSourceSha256: createHash("sha256").update(readFileSync(resolve(directory, "program-optimize.ts"))).digest("hex"),
});
const metadata = resolve(directory, "program-transformer.json");
renameSync(metadata, metadata + ".held");
try { assert.throws(() => derivation.transformationProvenance(), /ENOENT/); }
finally { renameSync(metadata + ".held", metadata); }
const identity = derivation.programBytesIdentity(bytes);
const policy = {
  policy: optimizer.programOptimizationPolicy, version: optimizer.programOptimizer.version,
  sha256: optimizer.programOptimizer.linuxX64Sha256,
  flags: Array.from(optimizer.programOptimizationFlags), environment: optimizer.programOptimizationEnvironment,
};
const receipt = {
  operation: "optimize-and-strip-program", input: identity, output: identity, transformer: provenance,
  operations: [{ format: 1, stage: "wasm-opt-before-name-strip", input: identity, output: identity,
    optimizer: policy, producerReceipt: null },
    { operation: "strip-wasm-name-sections", input: identity, output: identity }],
};
derivation.validateProgramDerivation(receipt, bytes);
const prepare: ProgramPreparation<WafflifyProcessOperation> = await loadWafflifyPreparation();
const product = prepare.prepare(bytes);
const result = product.operation;
assert.deepEqual(result.receipt.source, identity);
assert.equal(result.receipt.profile, "ordinary");
assert.equal(result.receipt.output.sha256, createHash("sha256").update(product.bytes).digest("hex"));
const prepared = { ...receipt, output: result.output, operations: [...receipt.operations, result] };
validateProgramDerivation(prepared, product.bytes, undefined, undefined, prepare);
const reference = prepare.companion!.render("guest", result);
assert.ok(reference.includes(result.output.sha256));
assert.equal(prepare.companion!.suffix, "-prepared.ts");
assert.throws(() => validateProgramDerivation(prepared, product.bytes));
assert.throws(() => prepare.validate({ ...result, revision: result.revision + 1 }, product.bytes), /Rebuild/);
assert.throws(() => prepare.prepare(product.bytes), /__waffle_fatal/);
assert.throws(() => derivation.validateProgramDerivation({ ...receipt,
  transformer: { ...provenance, optimizerSourceSha256: "0".repeat(64) } }, bytes), /Optimizer source changed/);
assert.throws(() => derivation.validateProgramDerivation({ ...receipt,
  output: { ...identity, sha256: "0".repeat(64) } }, bytes), /Final program derivation identity/);
const source = resolve(directory, "program-optimize.ts");
const original = readFileSync(source);
try {
  writeFileSync(source, Buffer.concat([original, Buffer.from("\\n// changed source\\n")]));
  assert.throws(() => derivation.transformationProvenance());
} finally { writeFileSync(source, original); }
const features = Array.from(new TextEncoder().encode("not-supported"));
const featurePayload = [15].concat(Array.from(new TextEncoder().encode("target_features")), [1, 43, features.length], features);
writeFileSync(guest, Uint8Array.from(header.concat([0, featurePayload.length], featurePayload)));
assert.throws(() => optimizer.optimizeProgram({ source: guest, destination: resolve(root, "out.wasm"), verify() {} }), /Unsupported program target feature/);
`

const prepareRemedy = "run `bun run prepare:package` after the final commit"

/** The pack copies the gitignored tools `prepare` staged; fail with the remedy when they are stale. */
function assertPreparedForHead(): string {
  const staged = join(packageRoot, "tooling/program")
  const receiptPath = join(staged, "program-transformer.json")
  assert.ok(existsSync(receiptPath), `Missing ${receiptPath}; ${prepareRemedy}.`)
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repository,
    encoding: "utf8",
  }).trim()
  const { commit } = JSON.parse(readFileSync(receiptPath, "utf8")) as { commit: string }
  assert.equal(
    commit,
    head,
    `Packaged program tools were prepared from ${commit}, but HEAD is ${head}; ${prepareRemedy}.`,
  )
  for (const file of programToolSources)
    assert.deepEqual(
      readFileSync(join(staged, file)),
      readFileSync(join(repository, "tools", file)),
      `Packaged tooling/program/${file} differs from tools/${file}; ${prepareRemedy}.`,
    )
  return head
}

function checkWorkspacePrepare(scratch: string, installed: string): void {
  const workspace = join(scratch, "packages/waffle")
  cpSync(installed, workspace, { recursive: true })
  mkdirSync(join(scratch, "tools"))
  for (const file of programToolSources)
    writeFileSync(join(scratch, "tools", file), "// foreign consumer helper\n")
  const receipt = readFileSync(join(installed, "tooling/program/program-transformer.json"))
  execFileSync(process.execPath, [join(workspace, "prepare.ts")], {
    cwd: workspace,
    env: { ...process.env, CARGO: "/bin/false", WAFFLE_NETWORK_PREBUILT: "1" },
    stdio: "pipe",
  })
  for (const directory of ["tooling/program", "dist/tooling/program"]) {
    assert.deepEqual(readFileSync(join(workspace, directory, "program-transformer.json")), receipt)
    for (const file of programToolSources)
      assert.deepEqual(
        readFileSync(join(workspace, directory, file)),
        readFileSync(join(installed, "tooling/program", file)),
      )
  }
}

test(
  "packed build tools work without the repository in Node, Bun and a typed consumer",
  () => {
    const head = assertPreparedForHead()
    const scratch = mkdtempSync(join(tmpdir(), "waffle-build-tools-"))
    try {
      const installed = join(scratch, "node_modules/@waffle-os/runtime")
      mkdirSync(installed, { recursive: true })
      const archive = join(scratch, "waffle.tgz")
      execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", archive], {
        cwd: packageRoot,
        stdio: "pipe",
      })
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", installed])
      for (const file of programToolSources) {
        const original = readFileSync(join(repository, "tools", file))
        assert.deepEqual(readFileSync(join(installed, "tooling/program", file)), original)
        assert.deepEqual(readFileSync(join(installed, "dist/tooling/program", file)), original)
      }
      for (const file of ["scripts/build-wasi-libc.sh", "scripts/wasi-libc.json"])
        assert.deepEqual(readFileSync(join(installed, file)), readFileSync(join(packageRoot, file)))
      execFileSync(process.execPath, [join(installed, "prepare.ts")], {
        cwd: installed,
        env: { ...process.env, CARGO: "/bin/false", WAFFLE_NETWORK_PREBUILT: "1" },
        stdio: "pipe",
      })
      writeFileSync(join(scratch, "package.json"), '{"type":"module","private":true}\n')
      writeFileSync(join(scratch, "consumer.ts"), consumer)
      const provenance = JSON.parse(
        readFileSync(join(installed, "tooling/program/program-transformer.json"), "utf8"),
      )
      assert.equal(provenance.commit, head)
      // A consumer repository must not become the transformer's provenance.
      execFileSync("git", ["init", "--quiet"], { cwd: scratch })
      execFileSync(
        "git",
        [
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "consumer",
        ],
        { cwd: scratch },
      )
      checkWorkspacePrepare(scratch, installed)
      for (const runtime of ["node", "bun"]) {
        execFileSync(runtime, ["consumer.ts"], {
          cwd: scratch,
          env: {
            ...process.env,
            RUNTIME: runtime,
            TRANSFORMER_COMMIT: provenance.commit,
            EXPECTED_ENTRY_SUFFIX:
              runtime === "node"
                ? "/dist/tooling/program/program-build-tools.js"
                : "/tooling/program/program-build-tools.ts",
          },
          stdio: "pipe",
        })
      }
      writeFileSync(
        join(scratch, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ESNext",
            // A program builder, like the release scripts, has no browser libraries.
            lib: ["ESNext"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            noEmit: true,
            strict: true,
            skipLibCheck: true,
            allowImportingTsExtensions: true,
            types: ["bun"],
            typeRoots: [join(packageRoot, "node_modules/@types")],
          },
          files: ["consumer.ts"],
        }),
      )
      execFileSync(join(packageRoot, "node_modules/.bin/tsc"), ["-p", scratch], {
        stdio: "inherit",
      })

      // Standalone npm consumer (no Waffle checkout) runs packaged build-wasi-libc.sh with
      // GITHUB_ACTIONS=true, GITHUB_TOKEN, and cold CI_RELEASE_CACHE over GitHub-shaped fetch.
      const standalone = mkdtempSync(join(tmpdir(), "waffle-standalone-libc-"))
      try {
        const standalonePkg = join(standalone, "pkg")
        const standaloneSdk = join(standalone, "sdk")
        const releaseCache = join(standalone, "release-cache")
        const output = join(standalone, "sysroot")
        mkdirSync(standalonePkg, { recursive: true })
        mkdirSync(join(standaloneSdk, "bin"), { recursive: true })
        mkdirSync(releaseCache, { recursive: true })
        execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", standalonePkg])
        writeFileSync(join(standaloneSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n")
        writeFileSync(join(standaloneSdk, "bin/clang"), "#!/bin/sh\n", { mode: 0o755 })
        const tarEntries = wasiSysrootOutputs()
          .map((rel) => ({
            path: `sysroot/${rel}`,
            bytes: Buffer.from(`standalone:${rel}\n`),
            mode: 0o644,
          }))
          .concat([
            {
              path: "sysroot/share/wasm32-wasip1/sysroot-outputs.txt",
              bytes: Buffer.from(`${wasiSysrootOutputs().join("\n")}\n`),
              mode: 0o644,
            },
          ])
        const sysrootTarGz = createDeterministicTarGz(tarEntries)
        const sysrootSha = createHash("sha256").update(sysrootTarGz).digest("hex")
        const pinPath = join(standalonePkg, "scripts/wasi-libc.json")
        const pin = JSON.parse(readFileSync(pinPath, "utf8")) as {
          repository: string
          tag: string
          sysroots: Record<string, { asset: string; sha256: string }>
        }
        const sysroot = { ...pin.sysroots["wasm32-wasip1"]!, sha256: sysrootSha }
        const patchedPin = { ...pin, sysroots: { ...pin.sysroots, "wasm32-wasip1": sysroot } }
        writeFileSync(pinPath, `${JSON.stringify(patchedPin, null, 2)}\n`)
        const tarPath = join(standalone, "fixture-sysroot.tar.gz")
        writeFileSync(tarPath, sysrootTarGz)
        const fetchLog = join(standalone, "fetch-log.json")
        const preloadPath = join(standalone, "fetch-preload.mjs")
        const assetName = sysroot.asset
        const apiUrl = `https://api.github.com/repos/${patchedPin.repository}/releases/tags/${patchedPin.tag}`
        const assetApiUrl = `https://api.github.com/repos/${patchedPin.repository}/releases/assets/99`
        const signedUrl = "https://release-assets.githubusercontent.com/waffle-sysroot?sig=test"
        writeFileSync(
          preloadPath,
          `import { readFileSync, writeFileSync } from "node:fs";
const log = [];
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("authorization");
  log.push({ url, auth });
  writeFileSync(${JSON.stringify(fetchLog)}, JSON.stringify(log));
  if (url === ${JSON.stringify(apiUrl)}) {
    return Response.json({ assets: [{ name: ${JSON.stringify(assetName)}, url: ${JSON.stringify(assetApiUrl)} }] });
  }
  if (url === ${JSON.stringify(assetApiUrl)}) {
    return new Response(null, { status: 302, headers: { location: ${JSON.stringify(signedUrl)} } });
  }
  if (url === ${JSON.stringify(signedUrl)}) {
    return new Response(readFileSync(${JSON.stringify(tarPath)}));
  }
  return new Response("unexpected url: " + url, { status: 404 });
};
`,
        )
        execFileSync("bash", [join(standalonePkg, "scripts/build-wasi-libc.sh"), output], {
          cwd: standalone,
          env: {
            ...process.env,
            WASI_SDK_PATH: standaloneSdk,
            WASI_LIBC_SCRATCH_ROOT: standalone,
            CI_RELEASE_CACHE: releaseCache,
            GITHUB_ACTIONS: "true",
            GITHUB_TOKEN: "fixture-token",
            WAFFLE_WASI_LIBC_ARCHIVE: "",
            NODE_OPTIONS: `--import=${preloadPath}`,
          },
          stdio: "pipe",
        })
        assert.equal(hasSysrootOutputs(output), true)
        assert.equal(
          readFileSync(join(output, "lib/wasm32-wasip1/libc.a"), "utf8"),
          "standalone:lib/wasm32-wasip1/libc.a\n",
        )
        const requests = JSON.parse(readFileSync(fetchLog, "utf8")) as Array<{
          url: string
          auth: string | null
        }>
        assert.deepEqual(requests, [
          { url: apiUrl, auth: "Bearer fixture-token" },
          { url: assetApiUrl, auth: "Bearer fixture-token" },
          { url: signedUrl, auth: null },
        ])
        assert.equal(existsSync(join(standalone, "tools")), false)
      } finally {
        rmSync(standalone, { recursive: true, force: true })
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  testCap(11),
)

function workspaceFixture(scratch: string, name: string, origin: string): string {
  const installed = join(scratch, "packages/waffle")
  mkdirSync(join(installed, "tooling/program"), { recursive: true })
  mkdirSync(join(scratch, "tools"))
  writeFileSync(join(scratch, "package.json"), JSON.stringify({ name, private: true }))
  execFileSync("git", ["init", "--quiet"], { cwd: scratch })
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: scratch })
  execFileSync(
    "git",
    [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "workspace",
    ],
    { cwd: scratch },
  )
  for (const file of programToolSources)
    writeFileSync(join(scratch, "tools", file), "source " + file)
  return installed
}

test.each([
  "https://github.com/waffle-computer/kernel",
  "https://github.com/waffle-computer/kernel.git",
  "git@github.com:waffle-computer/kernel.git",
  "ssh://git@github.com/waffle-computer/kernel",
])(
  "the canonical repository packages its own tool sources (%s)",
  (origin) => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-tool-canonical-"))
    try {
      const installed = workspaceFixture(scratch, "waffle-monorepo", origin)
      const staged = join(installed, "tooling/program")
      packageProgramTools(installed)
      for (const file of programToolSources)
        assert.equal(readFileSync(join(staged, file), "utf8"), "source " + file)
      const receipt = JSON.parse(readFileSync(join(staged, "program-transformer.json"), "utf8"))
      assert.match(receipt.commit, /^[a-f0-9]{40}$/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  testCap(3),
)

test.each([
  ["consumer", "https://github.com/example/consumer.git"],
  ["waffle-monorepo", "https://github.com/example/consumer.git"],
  ["waffle-monorepo", "https://github.com/ShaulLavo/waffle.git"],
  ["waffle-monorepo", "https://github.com/waffle-computer/kernel-fork.git"],
])(
  "workspace-shaped consumers preserve packaged tools (%s, %s)",
  (name, origin) => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-tool-workspace-"))
    try {
      const installed = workspaceFixture(scratch, name, origin)
      const staged = join(installed, "tooling/program")
      for (const file of programToolSources) writeFileSync(join(staged, file), "packaged " + file)
      const metadata = join(staged, "program-transformer.json")
      const receipt = '{"commit":"' + "a".repeat(40) + '"}\n'
      writeFileSync(metadata, receipt)
      packageProgramTools(installed)
      for (const file of programToolSources)
        assert.equal(readFileSync(join(staged, file), "utf8"), "packaged " + file)
      assert.equal(readFileSync(metadata, "utf8"), receipt)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  testCap(3),
)
