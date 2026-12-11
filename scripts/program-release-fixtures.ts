import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { stageProgram } from "../tools/program-build-tools.ts";
import { noticeFile, wasiLibcNotices } from "../tools/program-notices.ts";
import { programBytesIdentity, transformationProvenance } from "../tools/program-derivation.ts";
import { programSymbolsReference } from "../tools/program-symbols.ts";
import { preparingStepInputs } from "../tools/program-source-archive.ts";
import {
  preparedReceiptOf,
  preparedReference,
  wafflifyPreparation,
} from "../tools/program-wafflify.ts";
import { programToolSources } from "../packages/waffle/tooling/program-tools-package.ts";
import { cappedWasiFixture } from "../packages/python/scripts/wasi-artifact-fixture.ts";
import { buildNodeModules } from "../packages/waffle/build.ts";
import { NETWORK_ASSETS } from "../packages/waffle/tooling/build-network.ts";

const repository = resolve(import.meta.dirname, "..");
const runtimeVersion: unknown = JSON.parse(
  readFileSync(resolve(repository, "packages/waffle/package.json"), "utf8"),
).version;
if (typeof runtimeVersion !== "string") throw new Error("Runtime fixture needs a package version");
const baseFamilies = ["coreutils", "findutils", "grep", "sed", "ripgrep", "base"];
const sharedSupportDirs = ["program-support", "process-consumer"];
const sharedRepoFiles = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "package.json",
  "tools/tar-gz.ts",
  "tools/ci-release-download.ts",
  "tools/wasi-libc-install.ts",
  "tools/program-build-tools.ts",
  "tools/program-fork-verifier.ts",
  "tools/program-fork-wasm.ts",
  "tools/wasm-format.ts",
  "tools/program-optimize.ts",
  "tools/program-derivation.ts",
  "tools/program-symbols.ts",
  "tools/program-package.ts",
  "tools/program-notices.ts",
  "tools/program-spdx.ts",
  "tools/program-license-closure.ts",
  "tools/program-source-archive.ts",
  "tools/program-locales",
  "tools/licenses",
  "packages/waffle/package.json",
  "packages/waffle/scripts/build-wasi-libc.sh",
  "packages/waffle/scripts/wasi-libc.json",
  "packages/waffle/scripts/owned-command.ts",
  "packages/waffle/tooling/host-interface.ts",
  "packages/waffle/LICENSE",
  "packages/waffle/LICENSES",
].concat(preparingRepoFiles());

/** What the preparing step loads, derived from it as the source archive derives it. */
function preparingRepoFiles(): string[] {
  const inputs = preparingStepInputs((path) => {
    const full = resolve(repository, path);
    return existsSync(full) && statSync(full).isFile() ? readFileSync(full) : undefined;
  });
  return inputs.files.concat(inputs.workspace, inputs.members);
}

interface StagedStandInBytes {
  readonly wasm: Buffer;
  readonly gzip: Buffer;
  readonly brotli: Buffer;
  readonly receipt: Buffer;
  readonly named: Buffer;
  readonly symbols?: Buffer;
}

const stagedStandInCache = new Map<boolean, StagedStandInBytes>();

/**
 * Runs the real `stageProgram()` once per `emitSymbols` mode on `cappedWasiFixture` and retains
 * its immutable output buffers so fixture setup does not repeat identical `wasm-opt` + brotli work.
 */
function stagedStandIn(emitSymbols: boolean): StagedStandInBytes {
  const cached = stagedStandInCache.get(emitSymbols);
  if (cached) return cached;

  const tempDir = mkdtempSync(resolve(tmpdir(), "waffle-fixture-stage-"));
  const namedDir = resolve(tempDir, "named");
  const previousNamedDir = process.env.WAFFLE_NAMED_PROGRAMS_DIR;
  try {
    mkdirSync(namedDir, { recursive: true });
    const input = resolve(tempDir, "input.wasm");
    const dest = resolve(tempDir, "dist/fixture.wasm");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(input, cappedWasiFixture);
    process.env.WAFFLE_NAMED_PROGRAMS_DIR = namedDir;
    stageProgram(input, dest, {}, undefined, { emitSymbols, prepare: wafflifyPreparation });
    const staged: StagedStandInBytes = {
      wasm: readFileSync(dest),
      gzip: readFileSync(`${dest}.gz`),
      brotli: readFileSync(`${dest}.br`),
      receipt: readFileSync(resolve(tempDir, "dist/fixture-program.json")),
      named: readFileSync(resolve(namedDir, "fixture-named.wasm")),
      symbols: emitSymbols ? readFileSync(resolve(tempDir, "dist/fixture-symbols.json")) : undefined,
    };
    stagedStandInCache.set(emitSymbols, staged);
    return staged;
  } finally {
    if (previousNamedDir === undefined) delete process.env.WAFFLE_NAMED_PROGRAMS_DIR;
    else process.env.WAFFLE_NAMED_PROGRAMS_DIR = previousNamedDir;
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function prepareFixtureProducerSources(root: string, families: readonly string[]): void {
  if (families.includes("coreutils")) {
    execFileSync("node", [resolve(root, "packages/coreutils/scripts/prepare-checksum-source.ts")], {
      cwd: root,
      stdio: "pipe",
    });
    execFileSync(
      "node",
      [resolve(root, "packages/coreutils/scripts/prepare-utilities-source.ts")],
      {
        cwd: root,
        stdio: "pipe",
      },
    );
  }
  if (!families.includes("ripgrep")) return;
  const cachedRipgrep = resolve(
    repository,
    ".build/upstream-cache/bc5a3bc1c3d58a192a3c4731c6f2aa159e74b007ce6200d7f6ef05d8fb4e000e",
  );
  const env = existsSync(cachedRipgrep)
    ? { ...process.env, WAFFLE_UPSTREAM_ARCHIVE: cachedRipgrep }
    : process.env;
  execFileSync("node", [resolve(root, "packages/ripgrep/scripts/build-rg.ts"), "--prepare-only"], {
    cwd: root,
    env,
    stdio: "pipe",
  });
}

function git(root: string, args: string[]) {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8" }).trim();
}

function recipeFiles(packageRoot: string): string[] {
  const recipe = JSON.parse(readFileSync(resolve(packageRoot, "package-artifacts.json"), "utf8"));
  return recipe.files as string[];
}

function buildPreparedTemplate(templateRoot: string, families: readonly string[]): void {
  for (const family of families.concat(sharedSupportDirs)) {
    cpSync(resolve(repository, "packages", family), resolve(templateRoot, "packages", family), {
      recursive: true,
      filter: (path) => !/\/(node_modules|dist|public|\.build|target|\.sources)$/.test(path),
    });
  }
  for (const rel of sharedRepoFiles) {
    cpSync(resolve(repository, rel), resolve(templateRoot, rel), {
      recursive: true,
      dereference: true,
    });
  }
  writeFileSync(
    resolve(templateRoot, ".gitignore"),
    "dist/\npublic/\nnode_modules/\n.build/\n.sources/\n",
  );
  git(templateRoot, ["init", "-q"]);
  git(templateRoot, ["add", "-A"]);
  git(templateRoot, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "fixture",
  ]);
  prepareFixtureProducerSources(templateRoot, families);
  for (const family of families) writeArtifacts(resolve(templateRoot, "packages", family));
}

function emitNamedFixtures(root: string, families: readonly string[], namedDirectory: string): void {
  for (const family of families) {
    const packageRoot = resolve(root, "packages", family);
    const files = recipeFiles(packageRoot);
    for (const file of files) {
      if (!file.endsWith(".wasm")) continue;
      const emitSymbols = files.includes(file.replace(/\.wasm$/, "-symbols.json"));
      const staged = stagedStandIn(emitSymbols);
      const filename = `${basename(file, ".wasm")}-named.wasm`;
      writeFileSync(resolve(namedDirectory, filename), staged.named, { flag: "wx" });
    }
  }
}

/** Copies the real family sources and writes stand-in prepared outputs into a disposable repo. */
export function preparedFixture(
  scratch: string,
  name: string,
  extraFamilies: readonly string[] = [],
) {
  const root = resolve(scratch, name);
  const families = Array.from(new Set(baseFamilies.concat(extraFamilies)));
  const templateKey = createHash("sha256")
    .update(families.toSorted().join("\0"))
    .digest("hex")
    .slice(0, 16);
  const templateRoot = resolve(scratch, `.prepared-template-${templateKey}`);
  if (!existsSync(templateRoot)) {
    const stagingTemplate = mkdtempSync(resolve(scratch, ".prepared-template-stage-"));
    try {
      buildPreparedTemplate(stagingTemplate, families);
      cpSync(stagingTemplate, templateRoot, { recursive: true, verbatimSymlinks: true });
    } finally {
      rmSync(stagingTemplate, { recursive: true, force: true });
    }
  }
  cpSync(templateRoot, root, { recursive: true, verbatimSymlinks: true });
  const namedDirectory = process.env.WAFFLE_NAMED_PROGRAMS_DIR;
  if (namedDirectory) emitNamedFixtures(root, families, namedDirectory);
  return root;
}

/** Every staged guest links wasi-libc, so a family's notice carries its licence texts. */
function standInNotice(file: string) {
  const notice = `stand-in notice for ${file}\n`;
  if (!noticeFile.test(file)) return notice;
  return notice + wasiLibcNotices();
}

function writeArtifacts(packageRoot: string) {
  const files = recipeFiles(packageRoot);
  for (const file of files) {
    const path = resolve(packageRoot, file);
    mkdirSync(dirname(path), { recursive: true });
    // Staging writes derivations, prepared receipts, compressed companions and declared symbol
    // sidecars beside their guests.
    if (/-(?:program\.json|prepared\.ts|symbols\.json|symbols\.ts)$|\.wasm\.(?:gz|br)$/.test(file))
      continue;
    if (!file.endsWith(".wasm")) {
      writeFileSync(path, standInNotice(file));
      continue;
    }
    const emitSymbols = files.includes(file.replace(/\.wasm$/, "-symbols.json"));
    const staged = stagedStandIn(emitSymbols);
    const base = basename(path, ".wasm");
    const dir = dirname(path);
    writeFileSync(path, staged.wasm);
    writeFileSync(`${path}.gz`, staged.gzip);
    writeFileSync(`${path}.br`, staged.brotli);
    writeFileSync(resolve(dir, `${base}-program.json`), staged.receipt);
    writeFileSync(
      resolve(dir, `${base}-prepared.ts`),
      preparedReference(base, preparedReceiptOf(JSON.parse(staged.receipt.toString()))),
    );
    if (staged.symbols !== undefined) {
      writeFileSync(resolve(dir, `${base}-symbols.json`), staged.symbols);
      writeFileSync(
        resolve(dir, `${base}-symbols.ts`),
        programSymbolsReference(base, programBytesIdentity(staged.symbols)),
      );
    }
  }
}

export async function prepareRuntimeFixture(scratch: string, version = String(runtimeVersion)) {
  const root = resolve(scratch, "runtime-source");
  cpSync(resolve(repository, "packages/waffle"), root, {
    recursive: true,
    filter: (path) => !/\/(node_modules|dist|\.build|target|\.sources)$/.test(path),
  });
  const packagePath = resolve(root, "package.json");
  const packageManifest = JSON.parse(readFileSync(packagePath, "utf8"));
  packageManifest.version = version;
  writeFileSync(packagePath, JSON.stringify(packageManifest, null, 2) + "\n");
  const tools = resolve(root, "tooling/program");
  mkdirSync(tools, { recursive: true });
  for (const file of programToolSources)
    cpSync(resolve(repository, "tools", file), resolve(tools, file), { dereference: true });
  writeFileSync(
    resolve(tools, "program-transformer.json"),
    JSON.stringify(transformationProvenance()) + "\n",
  );
  writeNetworkFixture(root);
  await buildNodeModules(root, async () => {});
  const destination = resolve(scratch, "runtime-archive");
  mkdirSync(destination);
  execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--destination", destination], {
    cwd: root,
    env: { ...process.env, WAFFLE_NETWORK_PREBUILT: "1" },
    stdio: "pipe",
  });
  const archive = resolve(destination, `waffle-os-runtime-${version}.tgz`);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  return { archive, sha256: digest, version };
}

/** Metadata tests carry explicit stand-ins and must never execute networking. */
function writeNetworkFixture(root: string): void {
  const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
  const buffer =
    'export function instantiate() { throw new Error("Networking is outside this metadata fixture"); }\n';
  const assets = new Map<string, string | Uint8Array>([
    ["network.wasm", wasm],
    ["network.sha256", createHash("sha256").update(wasm).digest("hex")],
    ["network.buffer.js", buffer],
    ["network.buffer.sha256", createHash("sha256").update(buffer).digest("hex")],
    ["network.input-hash", "metadata-only network fixture"],
    ["network.growth.json", JSON.stringify({ fixture: "metadata-only, not executable" })],
  ]);
  for (const asset of NETWORK_ASSETS) {
    const content = assets.get(asset);
    if (content === undefined) throw new Error(`Missing metadata network fixture: ${asset}`);
    writeFileSync(resolve(root, "browser/net", asset), content);
  }
}
