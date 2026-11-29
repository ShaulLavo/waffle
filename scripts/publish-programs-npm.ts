import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyPackedSpdxClosure } from "../tools/program-license-closure.ts";
import {
  assertContentAddressedSourceFilename,
  formatSourceSums,
  verifyCorrespondingSourceArchive,
  verifyCorrespondingSourceBytes,
} from "../tools/program-source-archive.ts";
import type { ReleasedPackage, ReleaseManifest } from "./program-release.ts";

const registry = "https://registry.npmjs.org";
const commandTimeout = 120_000;
const canonicalGitHubAssetBase =
  /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/programs-v\d+\.\d+\.\d+$/;

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertArchive(path: string, receipt: { bytes: number; sha256: string }) {
  const bytes = readFileSync(path);
  assert.equal(bytes.length, receipt.bytes, `${path}: archive size differs`);
  assert.equal(sha256(bytes), receipt.sha256, `${path}: archive hash differs`);
}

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
  const allowCopyleft = new Set(manifest.licenseGate.allowCopyleftFamilies);
  const baseClosure = baseClosureFromPackages(manifest.packages);
  for (const pkg of manifest.packages) {
    assert.ok(pkg.spdx, `${pkg.name}: missing SPDX closure proof`);
    assert.ok(pkg.correspondingSource, `${pkg.name}: missing corresponding source receipt`);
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
    signal: AbortSignal.timeout(commandTimeout),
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
      signal: AbortSignal.timeout(commandTimeout),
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

export function packNpmProgram(
  source: string,
  pkg: ReleasedPackage,
  closure: ReadonlyMap<string, ReleasedPackage>,
  scratch: string,
  allowCopyleftFamilies: ReadonlySet<string> = new Set(),
): { archive: string; receipt: ReleasedPackage } {
  assertArchive(source, pkg);
  assert.ok(pkg.spdx, `${pkg.name}: missing SPDX closure receipt`);
  assert.ok(pkg.correspondingSource, `${pkg.name}: missing corresponding source receipt`);
  assertContentAddressedSourceFilename(
    pkg.name,
    pkg.correspondingSource.filename,
    pkg.correspondingSource.sha256,
  );
  const slug = /^@waffle-os\/([a-z0-9-]+)$/.exec(pkg.name)?.[1];
  assert.ok(slug, `Invalid program package name ${pkg.name}`);
  assert.match(pkg.version, /^[0-9]+\.[0-9]+\.[0-9]+$/);
  const filename = `${slug}-${pkg.version}.tgz`;
  const sourceDirectory = join(scratch, "source");
  mkdirSync(sourceDirectory);
  execFileSync("tar", ["-xzf", source, "-C", sourceDirectory], { timeout: commandTimeout });
  const stage = join(sourceDirectory, "package");
  const manifestPath = join(stage, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  delete manifest.private;
  manifest.license = pkg.spdx.effectiveSpdx;
  manifest.waffleCorrespondingSource = {
    schema: pkg.correspondingSource.schema,
    filename: pkg.correspondingSource.filename,
    url: pkg.correspondingSource.url,
    bytes: pkg.correspondingSource.bytes,
    sha256: pkg.correspondingSource.sha256,
    manifestSha256: pkg.correspondingSource.manifestSha256,
  };
  manifest.publishConfig = { access: "public", provenance: true, registry };

  const closureDependencies: Record<string, string> = {};
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
    const dependencies = manifest[field] as Record<string, string> | undefined;
    if (!dependencies) continue;
    for (const [name, spec] of Object.entries(dependencies)) {
      const target = closure.get(name);
      if (!target) continue;
      assert.equal(spec, target.url, `${pkg.name}: unexpected staged edge for ${name}`);
      dependencies[name] = target.version;
      closureDependencies[name] = target.version;
    }
  }

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const packed = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", scratch], {
    cwd: stage,
    encoding: "utf8",
    timeout: commandTimeout,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  assert.equal(packed, `waffle-os-${filename}`, `${pkg.name}: unexpected npm pack filename`);
  const archive = join(scratch, packed);
  const bytes = readFileSync(archive);
  const unpacked = join(scratch, "npm");
  mkdirSync(unpacked);
  execFileSync("tar", ["-xzf", archive, "-C", unpacked], { timeout: commandTimeout });
  const unpackedRoot = join(unpacked, "package");
  for (const artifact of pkg.artifacts) {
    assertArchive(join(unpackedRoot, artifact.path), artifact);
  }
  const repackedManifest = JSON.parse(
    readFileSync(join(unpackedRoot, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(
    repackedManifest.license,
    pkg.spdx.effectiveSpdx,
    `${pkg.name}: repacked npm manifest license differs`,
  );
  assert.deepEqual(
    repackedManifest.waffleCorrespondingSource,
    manifest.waffleCorrespondingSource,
    `${pkg.name}: repacked npm manifest corresponding source metadata differs`,
  );
  verifyPackedSpdxClosure(
    unpackedRoot,
    pkg.name,
    pkg.spdx,
    pkg.artifacts,
    pkg.spdx.inBaseClosure,
    allowCopyleftFamilies,
    pkg.sourceDirectory.replace(/^packages\//, ""),
  );
  return {
    archive,
    receipt: {
      ...pkg,
      filename,
      url: `${registry}/${pkg.name}/-/${filename}`,
      bytes: bytes.length,
      sha256: sha256(bytes),
      closureDependencies,
    },
  };
}

async function alreadyPublished(
  receipt: ReleasedPackage,
  fetcher: typeof fetch,
  registryBase: string,
): Promise<boolean> {
  const targetUrl =
    registryBase === registry
      ? receipt.url
      : `${registryBase.replace(/\/+$/, "")}/${receipt.name}/-/${receipt.filename}`;
  const response = await fetcher(targetUrl, { signal: AbortSignal.timeout(commandTimeout) });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  assert.equal(response.status, 200, `Cannot read ${targetUrl}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(bytes.length, receipt.bytes, `${targetUrl}: existing npm archive size differs`);
  assert.equal(sha256(bytes), receipt.sha256, `${targetUrl}: existing npm archive hash differs`);
  return true;
}

export interface PublishProgramsOptions {
  readonly dryRun?: boolean;
  readonly existingReceipt?: { readonly path?: string; readonly sha256?: string };
  /** Test/dry-run override for durable source readback base URL. Refused when dryRun is false unless testHooks provided. */
  readonly sourceReadbackBase?: string;
  /** Test-only hooks for offline registry/publish simulation. */
  readonly testHooks?: {
    readonly fetchImpl?: typeof fetch;
    readonly registryBase?: string;
    readonly publishArchive?: (archive: string, receipt: ReleasedPackage) => void;
  };
}

function publishOneArchive(
  archive: string,
  pkgReceipt: ReleasedPackage,
  scratch: string,
  publishArchive?: (archive: string, receipt: ReleasedPackage) => void,
): void {
  if (publishArchive) {
    publishArchive(archive, pkgReceipt);
    return;
  }
  execFileSync("npm", ["publish", archive, "--provenance", "--access", "public"], {
    cwd: scratch,
    stdio: "inherit",
    timeout: commandTimeout,
  });
}

async function filterPendingPackages(
  staged: readonly { readonly archive: string; readonly receipt: ReleasedPackage }[],
  fetcher: typeof fetch,
  registryBase: string,
): Promise<{ readonly archive: string; readonly receipt: ReleasedPackage }[]> {
  const pending: { readonly archive: string; readonly receipt: ReleasedPackage }[] = [];
  for (const item of staged) {
    if (!(await alreadyPublished(item.receipt, fetcher, registryBase))) pending.push(item);
  }
  return pending;
}

export async function publishPrograms(
  assets: string,
  output: string,
  options: PublishProgramsOptions = {},
): Promise<ReleaseManifest> {
  const dryRun = options.dryRun ?? false;
  const existingReceipt = options.existingReceipt ?? {};
  if (options.sourceReadbackBase !== undefined && !dryRun && !options.testHooks) {
    throw new Error("--source-readback-base is allowed only with --dry-run");
  }
  const manifest = JSON.parse(
    readFileSync(join(assets, "program-release.json"), "utf8"),
  ) as ReleaseManifest;
  assertPublishableManifest(manifest, assets);
  const allowCopyleft = new Set(manifest.licenseGate.allowCopyleftFamilies);
  const closure = new Map(manifest.packages.map((pkg) => [pkg.name, pkg]));
  const scratch = mkdtempSync(join(tmpdir(), "waffle-npm-program-"));
  try {
    const staged = manifest.packages.map((pkg) => {
      const directory = mkdtempSync(join(scratch, "package-"));
      return packNpmProgram(join(assets, pkg.filename), pkg, closure, directory, allowCopyleft);
    });
    const packages = staged.map(({ receipt }) => receipt);
    const receipt: ReleaseManifest = { ...manifest, assetBase: registry, packages };
    const contents = `${JSON.stringify(receipt, null, 2)}\n`;
    if (existingReceipt.path !== undefined) {
      assert.ok(
        readFileSync(existingReceipt.path, "utf8") === contents,
        `Existing npm receipt differs for ${manifest.tag}`,
      );
    }
    if (existingReceipt.sha256 !== undefined) {
      assert.equal(
        sha256(contents),
        existingReceipt.sha256,
        `Draft receipt SHA-256 differs for ${manifest.tag}`,
      );
    }
    // Durable consumer readback gate runs BEFORE the first npm publish on every attempt (including retries).
    await verifyDurableSourceReadback(manifest, {
      sourceReadbackBase: options.sourceReadbackBase,
      fetchImpl: options.testHooks?.fetchImpl,
    });
    if (dryRun) return receipt;
    const fetcher = options.testHooks?.fetchImpl ?? fetch;
    const registryBase = options.testHooks?.registryBase ?? registry;
    const pending = await filterPendingPackages(staged, fetcher, registryBase);
    for (const { archive, receipt: pkgReceipt } of pending) {
      publishOneArchive(archive, pkgReceipt, scratch, options.testHooks?.publishArchive);
    }
    writeFileSync(output, contents);
    return receipt;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      "existing-receipt": { type: "string" },
      "existing-receipt-sha256": { type: "string" },
      "source-readback-base": { type: "string" },
    },
  });
  const [assets, output] = positionals;
  const dryRun = values["dry-run"];
  assert.ok(assets && (output || dryRun), "Expected assets directory and npm receipt output path");
  await publishPrograms(resolve(assets), resolve(output ?? assets), {
    dryRun,
    sourceReadbackBase: values["source-readback-base"],
    existingReceipt: {
      path: values["existing-receipt"],
      sha256: values["existing-receipt-sha256"],
    },
  });
}
