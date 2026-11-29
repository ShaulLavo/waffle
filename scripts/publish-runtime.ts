import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  assertRuntimeManifest,
  assertWaffleFamilyManifest,
  type HostInterface,
} from "../packages/waffle/tooling/host-interface.ts";
import {
  assertArchive,
  assertSamePackagePayload,
  extractPackage,
  npmArchiveFilename,
  npmArchiveUrl,
  npmPack,
  npmPublish,
  npmReadback,
  readObject,
  readPackedManifest,
  retainPack,
  sha256,
} from "./npm-release-archive.ts";

const root = resolve(import.meta.dirname, "..");
const receiptFilename = "runtime-release.json";
const packageDirectories = { runtime: "packages/waffle", relay: "packages/waffle-relay" } as const;
type PackageKind = keyof typeof packageDirectories;

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  execFileSync(command, args, { cwd: root, env, stdio: "inherit" });
}

function git(args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function sourceOptions() {
  const sourceCommit = git(["rev-parse", "HEAD"]);
  assert.equal(
    git([
      "status",
      "--porcelain",
      "--",
      "packages/waffle",
      "packages/waffle-relay",
      "scripts",
      "tools",
      "Cargo.lock",
      "bun.lock",
    ]),
    "",
    "Runtime pack needs clean release sources",
  );
  const runtime = sourceManifest("runtime");
  const relay = sourceManifest("relay");
  const hostInterface = assertRuntimeManifest(runtime, packageDirectories.runtime);
  assert.equal(assertWaffleFamilyManifest(relay, packageDirectories.relay), hostInterface);
  assert.equal(runtime.version, relay.version, "Runtime and relay versions differ");
  assert.ok(
    typeof runtime.version === "string" && /^\d+\.\d+\.\d+$/.test(runtime.version),
    "Expected an exact package version",
  );
  return { sourceCommit, hostInterface, version: runtime.version };
}

function sourceManifest(kind: PackageKind, ref = "HEAD") {
  const path = `${packageDirectories[kind]}/package.json`;
  return readObject(git(["show", `${ref}:${path}`]), path);
}

function preparePackages(): void {
  const networkWasm = resolve(root, "packages/waffle/browser/net/network.wasm");
  if (!existsSync(networkWasm)) run("bun", ["run", "build:network"]);
  const buildEnv = { ...process.env, WAFFLE_NETWORK_PREBUILT: "1" };
  run("bun", ["packages/waffle-relay/scripts/prepare-native.ts"], buildEnv);
  run("bun", ["run", "prepare:package"], buildEnv);
  run("bun", ["run", "--cwd", "packages/waffle", "tooling/check-package-metadata.ts"], buildEnv);
  run("bun", ["run", "--cwd", "packages/waffle-relay", "build"], buildEnv);
}

function inspectPackage(
  kind: PackageKind,
  directory: string,
  source: ReturnType<typeof sourceOptions>,
) {
  const packagePath = packageDirectories[kind];
  const name = `@waffle-os/${kind}`;
  const path = `${kind}/${npmArchiveFilename(name, source.version)}`;
  const archivePath = join(directory, path);
  const packed = readPackedManifest(archivePath);
  const manifest = readObject(packed, archivePath);
  assert.equal(manifest.name, name, archivePath);
  assert.equal(manifest.version, source.version, archivePath);
  assert.equal(
    manifest.gitHead,
    source.sourceCommit,
    `${name}: gitHead differs from the source commit`,
  );
  const hostInterface: HostInterface =
    kind === "runtime"
      ? assertRuntimeManifest(manifest, name)
      : assertWaffleFamilyManifest(manifest, name);
  assert.equal(hostInterface, source.hostInterface, `${name}: host interface differs`);
  const bytes = readFileSync(archivePath);
  return {
    name,
    version: source.version,
    sourceCommit: source.sourceCommit,
    hostInterface,
    packagePath,
    path,
    url: npmArchiveUrl(name, source.version),
    bytes: bytes.length,
    sha256: sha256(bytes),
    packageManifestSha256: sha256(packed),
  };
}

function packPackage(
  kind: PackageKind,
  directory: string,
  source: ReturnType<typeof sourceOptions>,
) {
  const scratch = mkdtempSync(join(directory, ".package-"));
  try {
    const intermediate = join(scratch, "prepared.tgz");
    execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", intermediate], {
      cwd: join(root, packageDirectories[kind]),
    });
    const stage = extractPackage(intermediate, join(scratch, "prepared"));
    const manifestPath = join(stage, "package.json");
    const manifest = readObject(readFileSync(manifestPath, "utf8"), manifestPath);
    manifest.gitHead = source.sourceCommit;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const filename = npmArchiveFilename(`@waffle-os/${kind}`, source.version);
    const archive = npmPack(stage, scratch, `waffle-os-${filename}`);
    const packed = extractPackage(archive, join(scratch, "npm"));
    assertSamePackagePayload(stage, packed, kind);
    assert.deepEqual(
      readObject(readFileSync(join(packed, "package.json"), "utf8"), kind),
      manifest,
    );
    mkdirSync(join(directory, kind));
    renameSync(archive, join(directory, kind, filename));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function createReceipt(directory: string, source: ReturnType<typeof sourceOptions>) {
  return {
    schema: "waffle-runtime-release/1",
    ...source,
    packages: [
      inspectPackage("runtime", directory, source),
      inspectPackage("relay", directory, source),
    ],
  };
}

function pack(directory: string): void {
  const source = sourceOptions();
  retainPack(directory, (stage) => {
    preparePackages();
    packPackage("runtime", stage, source);
    packPackage("relay", stage, source);
    writeFileSync(
      join(stage, receiptFilename),
      `${JSON.stringify(createReceipt(stage, source), null, 2)}\n`,
    );
  });
}

function verify(directory: string) {
  const receipt = createReceipt(directory, sourceOptions());
  assert.deepEqual(
    readObject(readFileSync(join(directory, receiptFilename), "utf8"), receiptFilename),
    receipt,
    "Retained runtime and relay archive receipt differs",
  );
  return receipt;
}

function isVersionCommit(version: string): boolean {
  const previousRuntime = sourceManifest("runtime", "HEAD^1");
  const previousRelay = sourceManifest("relay", "HEAD^1");
  return previousRuntime.version !== version && previousRelay.version !== version;
}

function needsTag(tag: string, sourceCommit: string): boolean {
  const result = spawnSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`], {
    cwd: root,
    encoding: "utf8",
  });
  assert.ok(result.status === 0 || result.status === 1, `Could not check tag ${tag}`);
  if (result.status === 1) return true;
  assert.equal(result.stdout.trim(), sourceCommit, `${tag} points at a different commit`);
  return false;
}

export async function githubReleaseMissing(
  tag: string,
  environment: NodeJS.ProcessEnv = process.env,
  request: (url: string, options: RequestInit) => Promise<Response> = fetch,
): Promise<boolean> {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = environment;
  assert.ok(GITHUB_API_URL && GITHUB_REPOSITORY && GITHUB_TOKEN, "Missing GitHub release context");
  const response = await request(
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/tags/${encodeURIComponent(tag)}`,
    {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${GITHUB_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
  );
  await response.body?.cancel();
  if (response.status === 404) return true;
  assert.equal(response.status, 200, `Could not inspect release ${tag}: HTTP ${response.status}`);
  return false;
}

async function publish(directory: string): Promise<void> {
  const { packages, sourceCommit, version } = verify(directory);
  assert.ok(isVersionCommit(version), "Publication requires the versioned source commit");
  const tags = packages.map(({ name, version }) => {
    const tag = `${name}@${version}`;
    return { tag, packageName: name, create: needsTag(tag, sourceCommit) };
  });
  const alreadyPublished = await Promise.all(packages.map((pkg) => npmReadback(pkg, sourceCommit)));
  for (const [index, pkg] of packages.entries()) {
    if (alreadyPublished[index]) continue;
    const archive = join(directory, pkg.path);
    assertArchive(archive, pkg);
    npmPublish(archive);
    assert.ok(
      await npmReadback(pkg, sourceCommit),
      `${pkg.name}: npm archive is missing after publication`,
    );
  }
  const output = process.env.CHANGESETS_OUTPUT;
  for (const { tag, packageName, create } of tags) {
    if (create) git(["tag", "-a", tag, "-m", tag, sourceCommit]);
    if (!output) continue;
    if (!create && !(await githubReleaseMissing(tag))) continue;
    appendFileSync(output, `${JSON.stringify({ type: "git-tag", tag, packageName })}\n`);
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "pack-dir": { type: "string" },
      "verify-dir": { type: "string" },
      "publish-dir": { type: "string" },
      "workflow-dir": { type: "string" },
    },
  });
  assert.equal(
    Object.values(values).length,
    1,
    "Usage: bun scripts/publish-runtime.ts (--pack-dir DIR | --verify-dir DIR | --publish-dir DIR | --workflow-dir DIR)",
  );
  if (values["pack-dir"]) pack(resolve(values["pack-dir"]));
  if (values["verify-dir"]) verify(resolve(values["verify-dir"]));
  if (values["publish-dir"]) await publish(resolve(values["publish-dir"]));
  if (values["workflow-dir"]) {
    const { version } = sourceOptions();
    if (isVersionCommit(version)) {
      const directory = resolve(values["workflow-dir"]);
      pack(directory);
      run("bun", [
        "packages/waffle/tooling/tarball-smoke.ts",
        join(directory, "runtime", `runtime-${version}.tgz`),
      ]);
      run("bun", [
        "packages/waffle-relay/scripts/pack-check.ts",
        join(directory, "relay", `relay-${version}.tgz`),
      ]);
      await publish(directory);
    } else {
      console.log(`Runtime and relay ${version} are unchanged on this commit`);
    }
  }
}
