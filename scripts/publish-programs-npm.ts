import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assertWaffleFamilyManifest } from "../packages/waffle/tooling/host-interface.ts";
import { verifyPackedSpdxClosure } from "../tools/program-license-closure.ts";
import {
  assertContentAddressedSourceFilename,
  formatSourceSums,
  verifyCorrespondingSourceArchive,
  verifyCorrespondingSourceBytes,
} from "../tools/program-source-archive.ts";
import {
  assertArchive,
  assertSamePackagePayload,
  extractPackage,
  npmArchiveUrl,
  npmPack,
  npmPublish,
  npmReadback,
  npmRegistry,
  npmReleaseTimeout,
  readObject,
  retainPack,
  sha256,
} from "./npm-release-archive.ts";
import {
  assetFilename,
  runtimeReleaseUrl,
  type ReleasedPackage,
  type ReleaseManifest,
} from "./program-release.ts";

export const npmProgramReceipt = "program-release-manifest.json";
const canonicalGitHubAssetBase =
  /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/programs-v\d+\.\d+\.\d+$/;

function enqueuePresentDeps(
  queue: string[],
  byName: ReadonlyMap<string, ReleasedPackage>,
  deps: readonly string[],
): void {
  for (const dep of deps) {
    if (byName.has(dep)) queue.push(dep);
  }
}

function baseClosureFromPackages(packages: readonly ReleasedPackage[]): Set<string> {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  if (!byName.has("@waffle-os/base")) return new Set();
  const closure = new Set<string>();
  const queue = ["@waffle-os/base"];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (closure.has(current)) continue;
    closure.add(current);
    const pkg = byName.get(current);
    if (!pkg) continue;
    enqueuePresentDeps(queue, byName, Object.keys(pkg.closureDependencies));
  }
  return closure;
}

export function assertPublishableManifest(manifest: ReleaseManifest, assets: string): void {
  assert.equal(
    manifest.schema,
    "waffle-program-release/3",
    `Refusing pre-gate or unsupported manifest schema: ${String((manifest as { schema?: unknown }).schema)}`,
  );
  assert.ok(
    manifest.licenseGate &&
      manifest.licenseGate.schema === "waffle-license-gate/1" &&
      manifest.licenseGate.verified === true,
    "Refusing manifest without a verified licenseGate",
  );
  assert.ok(
    Array.isArray(manifest.packages) && manifest.packages.length > 0,
    "Empty release manifest",
  );
  assert.match(
    manifest.assetBase,
    canonicalGitHubAssetBase,
    `Unexpected source release assetBase: ${manifest.assetBase}`,
  );
  assert.ok(
    manifest.assetBase.endsWith(`/${manifest.tag}`),
    "Source release tag and assetBase differ",
  );
  assert.match(manifest.sourceCommit, /^[a-f0-9]{40}$/);
  assert.deepEqual(
    manifest.order,
    manifest.packages.map((pkg) => pkg.name),
    "Package order differs",
  );
  assert.equal(new Set(manifest.order).size, manifest.order.length, "Duplicate program package");
  const allowCopyleft = new Set(manifest.licenseGate.allowCopyleftFamilies);
  const baseClosure = baseClosureFromPackages(manifest.packages);
  for (const pkg of manifest.packages) {
    assert.equal(pkg.version, manifest.version, `${pkg.name}: program version differs`);
    npmArchiveUrl(pkg.name, pkg.version);
    assert.equal(
      pkg.filename,
      assetFilename(pkg.name, pkg.version),
      `${pkg.name}: staged filename differs`,
    );
    assert.equal(
      pkg.url,
      `${manifest.assetBase}/${pkg.filename}`,
      `${pkg.name}: staged URL differs`,
    );
    assert.equal(
      pkg.waffleHostInterface,
      manifest.runtime.waffleHostInterface,
      `${pkg.name}: host interface differs`,
    );
    assert.ok(pkg.spdx, `${pkg.name}: missing SPDX closure proof`);
    assert.ok(pkg.correspondingSource, `${pkg.name}: missing corresponding source receipt`);
    assert.equal(
      pkg.correspondingSource.sourceCommit,
      manifest.sourceCommit,
      `${pkg.name}: corresponding source commit differs`,
    );
    assert.equal(
      pkg.correspondingSource.sourceTree,
      pkg.sourceTree,
      `${pkg.name}: corresponding source tree differs`,
    );
    assertContentAddressedSourceFilename(
      pkg.name,
      pkg.correspondingSource.filename,
      pkg.correspondingSource.sha256,
    );
    assert.equal(
      pkg.correspondingSource.url,
      `${manifest.assetBase}/${pkg.correspondingSource.filename}`,
      `${pkg.name}: corresponding source URL must point to the tag release assetBase`,
    );
    if (baseClosure.has(pkg.name)) {
      assert.equal(
        pkg.spdx.inBaseClosure,
        true,
        `${pkg.name}: member of @waffle-os/base closure must record inBaseClosure=true`,
      );
    }
    const inBase = baseClosure.has(pkg.name) || pkg.spdx.inBaseClosure;
    if (inBase) {
      assert.equal(
        pkg.spdx.category,
        "permissive",
        `${pkg.name}: @waffle-os/base closure must remain strictly permissive`,
      );
      assert.ok(
        !allowCopyleft.has(pkg.name) &&
          !allowCopyleft.has(pkg.sourceDirectory.replace(/^packages\//, "")),
        `${pkg.name}: copyleft opt-in is forbidden inside @waffle-os/base closure`,
      );
    }
    const stagedSourcePath = join(assets, pkg.correspondingSource.filename);
    verifyCorrespondingSourceArchive(
      stagedSourcePath,
      pkg.name,
      pkg.correspondingSource,
      pkg.artifacts,
      pkg.spdx,
    );
  }
  const sourceSumsPath = join(assets, "SOURCE-SHA256SUMS");
  assert.ok(existsSync(sourceSumsPath), "Missing staged SOURCE-SHA256SUMS");
  const expectedSums = formatSourceSums(manifest.packages.map((pkg) => pkg.correspondingSource));
  assert.equal(
    readFileSync(sourceSumsPath, "utf8"),
    expectedSums,
    "Staged SOURCE-SHA256SUMS differs from manifest",
  );
}

export async function verifyDurableSourceReadback(
  manifest: ReleaseManifest,
  options: {
    readonly sourceReadbackBase?: string;
    readonly fetchImpl?: typeof fetch;
  } = {},
): Promise<void> {
  const fetcher = options.fetchImpl ?? fetch;
  const base = (options.sourceReadbackBase ?? manifest.assetBase).replace(/\/+$/, "");
  const sumsUrl = `${base}/SOURCE-SHA256SUMS`;
  const sumsResponse = await fetcher(sumsUrl, {
    redirect: "follow",
    signal: AbortSignal.timeout(npmReleaseTimeout),
  });
  assert.equal(
    sumsResponse.status,
    200,
    `Durable source readback failed for ${sumsUrl}: HTTP ${sumsResponse.status}`,
  );
  const expectedSums = formatSourceSums(manifest.packages.map((pkg) => pkg.correspondingSource));
  assert.equal(
    await sumsResponse.text(),
    expectedSums,
    `Durable SOURCE-SHA256SUMS readback differs at ${sumsUrl}`,
  );

  for (const pkg of manifest.packages) {
    const sourceUrl = `${base}/${pkg.correspondingSource.filename}`;
    const response = await fetcher(sourceUrl, {
      redirect: "follow",
      signal: AbortSignal.timeout(npmReleaseTimeout),
    });
    assert.equal(
      response.status,
      200,
      `Durable source readback failed for ${pkg.name} at ${sourceUrl}: HTTP ${response.status}`,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    verifyCorrespondingSourceBytes(
      bytes,
      pkg.name,
      pkg.correspondingSource,
      pkg.artifacts,
      pkg.spdx,
    );
  }
}

const dependencyFields = ["dependencies", "peerDependencies", "optionalDependencies"] as const;

function npmManifest(
  stage: string,
  pkg: ReleasedPackage,
  closure: ReadonlyMap<string, ReleasedPackage>,
  commit: string,
) {
  const manifest = readObject(readFileSync(join(stage, "package.json"), "utf8"), pkg.name);
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.equal(assertWaffleFamilyManifest(manifest, pkg.name), pkg.waffleHostInterface);
  delete manifest.private;
  manifest.gitHead = commit;
  manifest.license = pkg.spdx.effectiveSpdx;
  const { schema, filename, url, bytes, sha256, manifestSha256 } = pkg.correspondingSource;
  manifest.waffleCorrespondingSource = { schema, filename, url, bytes, sha256, manifestSha256 };
  manifest.publishConfig = { access: "public", provenance: true, registry: npmRegistry };

  const closureDependencies: Record<string, string> = {};
  for (const field of dependencyFields) {
    const dependencies = manifest[field];
    if (!dependencies || typeof dependencies !== "object") continue;
    for (const [name, spec] of Object.entries(dependencies)) {
      const target = closure.get(name);
      if (!target) continue;
      assert.equal(spec, target.url, `${pkg.name}: unexpected staged edge for ${name}`);
      Reflect.set(dependencies, name, target.version);
      closureDependencies[name] = target.version;
    }
  }
  assert.deepEqual(
    Object.keys(closureDependencies).sort(),
    Object.keys(pkg.closureDependencies).sort(),
  );
  return { manifest, closureDependencies };
}

type StagedProgram = { readonly archive: string; readonly receipt: ReleasedPackage };

function inspectNpmProgram(
  source: string,
  archive: string,
  expected: ReturnType<typeof npmManifest>,
  pkg: ReleasedPackage,
  scratch: string,
  allowCopyleftFamilies: ReadonlySet<string>,
): StagedProgram {
  const unpacked = extractPackage(archive, join(scratch, "npm"));
  assert.deepEqual(
    readObject(readFileSync(join(unpacked, "package.json"), "utf8"), pkg.name),
    expected.manifest,
    `${pkg.name}: packed npm manifest differs`,
  );
  for (const artifact of pkg.artifacts) {
    assertArchive(join(unpacked, artifact.path), artifact);
  }
  verifyPackedSpdxClosure(
    unpacked,
    pkg.name,
    pkg.spdx,
    pkg.artifacts,
    pkg.spdx.inBaseClosure,
    allowCopyleftFamilies,
    pkg.sourceDirectory.replace(/^packages\//, ""),
  );
  assertSamePackagePayload(source, unpacked, pkg.name, (path) => path.endsWith(".orig"));
  const bytes = readFileSync(archive);
  return {
    archive,
    receipt: {
      ...pkg,
      filename: basename(archive),
      url: npmArchiveUrl(pkg.name, pkg.version),
      bytes: bytes.length,
      sha256: sha256(bytes),
      closureDependencies: expected.closureDependencies,
    },
  };
}

export function packNpmProgram(
  source: string,
  pkg: ReleasedPackage,
  closure: ReadonlyMap<string, ReleasedPackage>,
  scratch: string,
  allowCopyleftFamilies: ReadonlySet<string> = new Set(),
): StagedProgram {
  assertArchive(source, pkg);
  const stage = extractPackage(source, join(scratch, "source"));
  const expected = npmManifest(stage, pkg, closure, pkg.correspondingSource.sourceCommit);
  writeFileSync(join(stage, "package.json"), json(expected.manifest));
  const archive = npmPack(stage, scratch, assetFilename(pkg.name, pkg.version));
  return inspectNpmProgram(stage, archive, expected, pkg, scratch, allowCopyleftFamilies);
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function readSourceManifest(assets: string): ReleaseManifest {
  const manifest = JSON.parse(
    readFileSync(join(assets, "program-release.json"), "utf8"),
  ) as ReleaseManifest;
  assertPublishableManifest(manifest, assets);
  return manifest;
}

function receiptFor(source: ReleaseManifest, packages: ReleasedPackage[]): ReleaseManifest {
  return {
    ...source,
    assetBase: npmRegistry,
    runtime: { ...source.runtime, url: runtimeReleaseUrl(source.runtime.version) },
    packages,
  };
}

function programSums(packages: readonly ReleasedPackage[]): string {
  return packages.map(({ filename, sha256 }) => `${sha256}  ${filename}\n`).join("");
}

function inspectPrograms<T>(
  manifest: ReleaseManifest,
  inspect: (
    pkg: ReleasedPackage,
    closure: ReadonlyMap<string, ReleasedPackage>,
    scratch: string,
    allowCopyleft: ReadonlySet<string>,
  ) => T,
): T[] {
  const closure = new Map(manifest.packages.map((pkg) => [pkg.name, pkg]));
  const allowCopyleft = new Set(manifest.licenseGate.allowCopyleftFamilies);
  return manifest.packages.map((pkg) => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-npm-program-"));
    try {
      return inspect(pkg, closure, scratch, allowCopyleft);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

export function packPrograms(assets: string, destination: string): ReleaseManifest {
  const manifest = readSourceManifest(assets);
  return retainPack(destination, (output) => {
    const packages = inspectPrograms(manifest, (pkg, closure, scratch, allowCopyleft) => {
      const { archive, receipt } = packNpmProgram(
        join(assets, pkg.filename),
        pkg,
        closure,
        scratch,
        allowCopyleft,
      );
      copyFileSync(archive, join(output, receipt.filename));
      return receipt;
    });
    const receipt = receiptFor(manifest, packages);
    writeFileSync(join(output, "SHA256SUMS"), programSums(packages));
    writeFileSync(join(output, npmProgramReceipt), json(receipt));
    return receipt;
  });
}

type ExistingReceipt = { readonly path?: string; readonly sha256?: string };

export function verifyPrograms(assets: string, directory: string, existing: ExistingReceipt = {}) {
  const manifest = readSourceManifest(assets);
  const staged = inspectPrograms(manifest, (pkg, closure, scratch, allowCopyleft) => {
    const source = join(assets, pkg.filename);
    assertArchive(source, pkg);
    const stage = extractPackage(source, join(scratch, "source"));
    const expected = npmManifest(stage, pkg, closure, manifest.sourceCommit);
    return inspectNpmProgram(
      stage,
      join(directory, pkg.filename),
      expected,
      pkg,
      scratch,
      allowCopyleft,
    );
  });
  const receipt = receiptFor(
    manifest,
    staged.map(({ receipt }) => receipt),
  );
  const contents = readFileSync(join(directory, npmProgramReceipt), "utf8");
  assert.equal(contents, json(receipt), "Retained npm receipt differs from the staged closure");
  assert.equal(
    readFileSync(join(directory, "SHA256SUMS"), "utf8"),
    programSums(receipt.packages),
    "Retained SHA256SUMS differs",
  );
  if (existing.path !== undefined) {
    assert.equal(
      readFileSync(existing.path, "utf8"),
      contents,
      `Existing npm receipt differs for ${manifest.tag}`,
    );
  }
  if (existing.sha256 !== undefined) {
    assert.equal(
      sha256(contents),
      existing.sha256,
      `Draft receipt SHA-256 differs for ${manifest.tag}`,
    );
  }
  return { manifest, staged, receipt };
}

interface PublishProgramsOptions {
  readonly existingReceipt?: ExistingReceipt;
  readonly testHooks?: {
    readonly sourceReadbackBase: string;
    readonly registryBase: string;
    readonly publishArchive: (archive: string, receipt: ReleasedPackage) => void;
  };
}

export async function publishPrograms(
  assets: string,
  directory: string,
  options: PublishProgramsOptions = {},
): Promise<void> {
  const { manifest, staged } = verifyPrograms(assets, directory, options.existingReceipt);
  assert.equal(manifest.tagState, "tagged", "Publication requires a tagged release");
  assert.equal(manifest.dirty, false, "Publication requires clean release sources");
  assert.equal(
    manifest.runtime.input.kind,
    "published-release",
    "Publication needs an npm runtime",
  );
  if (!options.testHooks) assertTaggedCheckout(manifest);
  await verifyDurableSourceReadback(manifest, {
    sourceReadbackBase: options.testHooks?.sourceReadbackBase,
  });
  const base = options.testHooks?.registryBase;
  const pending: StagedProgram[] = [];
  for (const item of staged) {
    if (!(await npmReadback(item.receipt, manifest.sourceCommit, { base }))) pending.push(item);
  }
  const publish = options.testHooks?.publishArchive ?? npmPublish;
  for (const { archive, receipt } of pending) {
    assertArchive(archive, receipt);
    publish(archive, receipt);
    assert.ok(
      await npmReadback(receipt, manifest.sourceCommit, { base, afterPublish: true }),
      `${receipt.name}: npm archive is missing after publication`,
    );
  }
}

function assertTaggedCheckout(manifest: ReleaseManifest): void {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf8",
      timeout: npmReleaseTimeout,
    }).trim();
  const ref = `refs/tags/${manifest.tag}`;
  assert.equal(
    git(["cat-file", "-t", ref]),
    "tag",
    "Program publication requires an annotated tag",
  );
  assert.equal(
    git(["rev-parse", "HEAD"]),
    manifest.sourceCommit,
    "Publisher checkout differs from source commit",
  );
  assert.equal(
    git(["rev-parse", `${ref}^{commit}`]),
    manifest.sourceCommit,
    "Program tag differs from the source commit",
  );
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "pack-dir": { type: "string" },
      "verify-dir": { type: "string" },
      "publish-dir": { type: "string" },
      "existing-receipt": { type: "string" },
      "existing-receipt-sha256": { type: "string" },
      "source-readback-base": { type: "string" },
    },
  });
  const [source] = positionals;
  const pack = values["pack-dir"];
  const verify = values["verify-dir"];
  const publish = values["publish-dir"];
  assert.ok(
    source && positionals.length === 1 && [pack, verify, publish].filter(Boolean).length === 1,
    "Usage: bun scripts/publish-programs-npm.ts ASSETS (--pack-dir DIR | --verify-dir DIR | --publish-dir DIR)",
  );
  const assets = resolve(source);
  const existingReceipt = {
    path: values["existing-receipt"],
    sha256: values["existing-receipt-sha256"],
  };
  const sourceReadbackBase = values["source-readback-base"];
  assert.ok(verify || !sourceReadbackBase, "--source-readback-base needs --verify-dir");
  assert.ok(
    !pack || (!existingReceipt.path && !existingReceipt.sha256),
    "Existing receipt checks need --verify-dir or --publish-dir",
  );
  if (pack) packPrograms(assets, resolve(pack));
  if (verify) {
    const { manifest } = verifyPrograms(assets, resolve(verify), existingReceipt);
    if (sourceReadbackBase) await verifyDurableSourceReadback(manifest, { sourceReadbackBase });
  }
  if (publish) await publishPrograms(assets, resolve(publish), { existingReceipt });
}
