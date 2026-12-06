import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stageProgram } from "../tools/program-build-tools.ts";
import { wasiLibcNotices } from "../tools/program-notices.ts";
import { noticeFile } from "../tools/program-package.ts";
import { transformationProvenance } from "../tools/program-derivation.ts";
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
  "tools/program-build-tools.ts",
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
  "packages/waffle/scripts/owned-command.ts",
  "packages/waffle/patches/wasi-libc",
  "packages/waffle/tooling/host-interface.ts",
  "packages/waffle/LICENSE",
  "packages/waffle/LICENSES",
];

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

/** Copies the real family sources and writes stand-in prepared outputs into a disposable repo. */
export function preparedFixture(
  scratch: string,
  name: string,
  extraFamilies: readonly string[] = [],
) {
  const root = resolve(scratch, name);
  const families = Array.from(new Set(baseFamilies.concat(extraFamilies)));
  for (const family of families.concat(sharedSupportDirs)) {
    cpSync(resolve(repository, "packages", family), resolve(root, "packages", family), {
      recursive: true,
      filter: (path) => !/\/(node_modules|dist|public|\.build|target|\.sources)$/.test(path),
    });
  }
  for (const rel of sharedRepoFiles) {
    cpSync(resolve(repository, rel), resolve(root, rel), { recursive: true });
  }
  writeFileSync(resolve(root, ".gitignore"), "dist/\npublic/\nnode_modules/\n.build/\n.sources/\n");
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "fixture",
  ]);
  prepareFixtureProducerSources(root, families);
  for (const family of families) writeArtifacts(resolve(root, "packages", family));
  return root;
}

/** Every staged guest links wasi-libc, so a family's notice carries its licence texts. */
function standInNotice(file: string) {
  const notice = `stand-in notice for ${file}\n`;
  if (!noticeFile.test(file)) return notice;
  return notice + wasiLibcNotices();
}

function writeArtifacts(packageRoot: string) {
  const recipe = JSON.parse(readFileSync(resolve(packageRoot, "package-artifacts.json"), "utf8"));
  const files = recipe.files as string[];
  for (const file of files) {
    const path = resolve(packageRoot, file);
    mkdirSync(dirname(path), { recursive: true });
    // Staging writes derivations, compressed companions and declared symbol sidecars beside their guests.
    if (/-(?:program\.json|symbols\.json|symbols\.ts)$|\.wasm\.(?:gz|br)$/.test(file)) continue;
    if (!file.endsWith(".wasm")) {
      writeFileSync(path, standInNotice(file));
      continue;
    }
    const input = resolve(packageRoot, ".build/fixture-input.wasm");
    mkdirSync(dirname(input), { recursive: true });
    writeFileSync(input, cappedWasiFixture);
    const emitSymbols = files.includes(file.replace(/\.wasm$/, "-symbols.json"));
    stageProgram(input, path, {}, undefined, { emitSymbols });
    rmSync(input);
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
    cpSync(resolve(repository, "tools", file), resolve(tools, file));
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
