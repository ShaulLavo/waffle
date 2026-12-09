import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseHostInterface } from "../packages/waffle/tooling/host-interface.ts";
import { collectPackageSpdxClosure } from "../tools/program-license-closure.ts";
import { wasiLibcNotices } from "../tools/program-notices.ts";
import {
  buildCorrespondingSourceArchive,
  createDeterministicTarGz,
  formatSourceSums,
  REQUIRED_WASM_BUILD_TOOLS,
  sourceArchiveFilename,
  verifyCorrespondingSourceArchive,
  type CorrespondingSourceManifest,
} from "../tools/program-source-archive.ts";
import type { ReleasedPackage, ReleaseManifest } from "./program-release.ts";
import {
  npmProgramReceipt,
  packNpmProgram,
  packPrograms,
  publishPrograms,
  verifyPrograms,
} from "./publish-programs-npm.ts";

const repository = resolve(import.meta.dirname, "..");
const requiredWasmTools = REQUIRED_WASM_BUILD_TOOLS;

function identity(bytes: Uint8Array) {
  return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8" }).trim();
}

const mitLicense =
  "MIT License\n\nCopyright (c) 2026 Shaul Lavo\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n";

function createFixtureClosure(root: string, files: string[], extraPackage = false) {
  const repo = join(root, "repo");
  const assets = join(root, "assets");
  mkdirSync(assets, { recursive: true });
  const version = "0.0.24";
  const tag = `programs-v${version}`;
  const assetBase = `https://github.com/ShaulLavo/waffle/releases/download/${tag}`;
  const hostInterface = parseHostInterface(3, "fixture");
  const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);

  const pkgDirs = extraPackage ? ["coreutils", "fixture"] : ["fixture"];
  for (const dir of pkgDirs) {
    const pkgRoot = join(repo, "packages", dir);
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(join(pkgRoot, "LICENSE"), mitLicense);
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({ name: `@waffle-os/${dir}`, version: "0.0.0", license: "MIT" }, null, 2) +
        "\n",
    );
  }
  for (const rel of requiredWasmTools) {
    const dest = join(repo, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(repository, rel), dest, { dereference: true });
  }
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "fixture",
  ]);
  const commit = git(repo, ["rev-parse", "HEAD"]);

  const packages: ReleasedPackage[] = [];
  const coreEdge = `${assetBase}/waffle-os-coreutils-${version}.tgz`;
  for (const dir of pkgDirs) {
    const name = `@waffle-os/${dir}`;
    const filename = `waffle-os-${dir}-${version}.tgz`;
    const archivePath = join(assets, filename);
    const stageRoot = join(root, `stage-${dir}`);
    const stage = join(stageRoot, "package");
    mkdirSync(join(stage, "licenses"), { recursive: true });
    writeFileSync(join(stage, "LICENSE"), mitLicense);
    writeFileSync(join(stage, "licenses/LICENSE.upstream"), mitLicense);
    writeFileSync(join(stage, "licenses/wasi-libc.NOTICES.txt"), wasiLibcNotices());
    writeFileSync(join(stage, "guest.wasm"), wasm);
    const dependencies = dir === "fixture" ? { "@waffle-os/coreutils": coreEdge } : undefined;
    const packedFiles = dir === "fixture" ? files : ["LICENSE", "licenses", "guest.wasm"];
    const manifest = {
      name,
      version,
      private: true,
      files: packedFiles,
      waffleHostInterface: hostInterface,
      ...(dependencies ? { dependencies } : {}),
      peerDependencies: { "@waffle-os/runtime": "*" },
      scripts: { prepack: "exit 1" },
    };
    writeFileSync(join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    execFileSync("tar", ["-czf", archivePath, "-C", stageRoot, "package"]);
    const artifacts = [{ path: "guest.wasm", ...identity(wasm) }];
    const spdx = collectPackageSpdxClosure({
      repoRoot: repo,
      packageName: name,
      packageDirectory: dir,
      sourceRoot: join(repo, "packages", dir),
      packedRoot: stage,
      manifest,
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    });
    const sourceTree = git(repo, ["rev-parse", `HEAD:packages/${dir}`]);
    const correspondingSource = buildCorrespondingSourceArchive({
      repoRoot: repo,
      packageName: name,
      sourceDirectory: `packages/${dir}`,
      sourceCommit: commit,
      sourceTree,
      packedRoot: stage,
      spdx,
      artifacts,
      destinationDir: assets,
      assetBase,
    });
    packages.push({
      name,
      version,
      waffleHostInterface: hostInterface,
      sourceDirectory: `packages/${dir}`,
      sourceTree,
      sourceVersion: "0.0.0",
      filename,
      url: `${assetBase}/${filename}`,
      ...identity(readFileSync(archivePath)),
      closureDependencies: dependencies ?? {},
      registryDependencies: {},
      strippedFields: [],
      typeOnlyUndeclared: [],
      artifacts,
      guests: { descriptor: ["guest.wasm"], staticReference: [] },
      spdx,
      correspondingSource,
    });
  }

  const releaseManifest: ReleaseManifest = {
    schema: "waffle-program-release/3",
    operation: "release",
    tag,
    version,
    dirty: false,
    tagState: "tagged",
    assetBase,
    sourceCommit: commit,
    runtime: {
      name: "@waffle-os/runtime",
      version: "0.0.160",
      waffleHostInterface: hostInterface,
      input: { kind: "published-release" },
      url: "https://registry.npmjs.org/@waffle-os/runtime/-/runtime-0.0.160.tgz",
      bytes: 8,
      sha256: "a".repeat(64),
    },
    licenseGate: {
      schema: "waffle-license-gate/1",
      baseStrictPermissive: false,
      allowCopyleftFamilies: [],
      verified: true,
    },
    order: packages.map((pkg) => pkg.name),
    packages,
    installCheck: {
      registry: "none",
      requests: [],
      imports: [],
      wasm: [],
      runtimeRoots: 1,
      runtimeLockEntries: 1,
      hostInterfaces: packages.map((pkg) => ({
        name: pkg.name,
        waffleHostInterface: hostInterface,
      })),
    },
  };
  writeFileSync(
    join(assets, "program-release.json"),
    `${JSON.stringify(releaseManifest, null, 2)}\n`,
  );
  writeFileSync(
    join(assets, "SOURCE-SHA256SUMS"),
    formatSourceSums(packages.map((pkg) => pkg.correspondingSource)),
  );
  const pkg = packages.at(-1)!;
  const closure = new Map<string, ReleasedPackage>(packages.map((item) => [item.name, item]));
  if (!extraPackage) {
    closure.set("@waffle-os/coreutils", { ...pkg, name: "@waffle-os/coreutils", url: coreEdge });
  }
  return {
    assets,
    source: join(assets, pkg.filename),
    pkg,
    closure,
    wasm,
    manifest: releaseManifest,
  };
}

test("the npm receipt records the packed archive, SPDX license, corresponding source and original guest bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-npm-receipt-test-"));
  try {
    const { source, pkg, closure, wasm } = createFixtureClosure(root, [
      "LICENSE",
      "licenses",
      "guest.wasm",
    ]);
    const { archive, receipt } = packNpmProgram(source, pkg, closure, root);
    expect(receipt).toMatchObject({
      ...identity(readFileSync(archive)),
      url: "https://registry.npmjs.org/@waffle-os/fixture/-/fixture-0.0.24.tgz",
      filename: "waffle-os-fixture-0.0.24.tgz",
      closureDependencies: { "@waffle-os/coreutils": "0.0.24" },
      artifacts: pkg.artifacts,
      spdx: pkg.spdx,
      correspondingSource: pkg.correspondingSource,
    });
    expect(receipt.sha256).not.toBe(pkg.sha256);
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOf", archive, "package/package.json"], { encoding: "utf8" }),
    );
    expect(manifest.private).toBeUndefined();
    expect(manifest.gitHead).toBe(pkg.correspondingSource.sourceCommit);
    expect(manifest.license).toBe(pkg.spdx.effectiveSpdx);
    expect(manifest.waffleCorrespondingSource).toMatchObject({
      schema: "waffle-corresponding-source/1",
      filename: pkg.correspondingSource.filename,
      sha256: pkg.correspondingSource.sha256,
    });
    expect(manifest.dependencies).toEqual(receipt.closureDependencies);
    expect(manifest.peerDependencies).toEqual({ "@waffle-os/runtime": "*" });
    expect(execFileSync("tar", ["-xOf", archive, "package/guest.wasm"])).toEqual(Buffer.from(wasm));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("npm repacking refuses an archive missing admitted guest files or required license texts", () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-npm-receipt-test-"));
  try {
    const missingGuest = createFixtureClosure(join(root, "no-guest"), ["LICENSE", "licenses"]);
    expect(() =>
      packNpmProgram(
        missingGuest.source,
        missingGuest.pkg,
        missingGuest.closure,
        join(root, "no-guest"),
      ),
    ).toThrow(/guest\.wasm/);

    const missingLicense = createFixtureClosure(join(root, "no-license"), [
      "LICENSE",
      "guest.wasm",
    ]);
    expect(() =>
      packNpmProgram(
        missingLicense.source,
        missingLicense.pkg,
        missingLicense.closure,
        join(root, "no-license"),
      ),
    ).toThrow(/Missing required license text: licenses\/LICENSE\.upstream/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("publishPrograms gates the first npm publish and retries on durable source readback", async () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-npm-readback-test-"));
  const { assets, manifest } = createFixtureClosure(
    root,
    ["LICENSE", "licenses", "guest.wasm"],
    true,
  );
  const remoteFiles = new Map<string, Uint8Array>();
  remoteFiles.set("SOURCE-SHA256SUMS", readFileSync(join(assets, "SOURCE-SHA256SUMS")));
  for (const pkg of manifest.packages) {
    remoteFiles.set(
      pkg.correspondingSource.filename,
      readFileSync(join(assets, pkg.correspondingSource.filename)),
    );
  }
  const npmRegistry = new Map<string, Uint8Array>();
  const sourceRequests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/sources/")) {
        const file = path.slice("/sources/".length);
        sourceRequests.push(file);
        const bytes = remoteFiles.get(file);
        if (!bytes) return new Response("missing", { status: 404 });
        return new Response(bytes);
      }
      if (path.startsWith("/npm/")) {
        const key = path.slice("/npm/".length);
        const pkg = manifest.packages.find(
          (pkg) => key === `${encodeURIComponent(pkg.name)}/${pkg.version}`,
        );
        if (pkg) {
          const url = `https://registry.npmjs.org/${pkg.name}/-/${pkg.name.split("/")[1]}-${pkg.version}.tgz`;
          if (!npmRegistry.has(new URL(url).pathname.slice(1)))
            return new Response(null, { status: 404 });
          return Response.json({
            name: pkg.name,
            version: pkg.version,
            gitHead: manifest.sourceCommit,
            dist: { tarball: url },
          });
        }
        const bytes = npmRegistry.get(key);
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(bytes);
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    const sourceBase = `http://127.0.0.1:${server.port}/sources`;
    const registryBase = `http://127.0.0.1:${server.port}/npm`;
    const output = join(root, "npm");
    const finalReceipt = packPrograms(assets, output);

    const retainedFixture = finalReceipt.packages.at(-1)!;
    const retained = join(output, retainedFixture.filename);
    const original = readFileSync(retained);
    const differentArchive = Buffer.from(original);
    differentArchive[4] = 1;
    writeFileSync(retained, differentArchive);
    expect(() => verifyPrograms(assets, output)).toThrow(/Retained npm receipt differs/);
    expect(sourceRequests).toEqual([]);
    writeFileSync(retained, original);

    // 1. Missing durable source asset aborts BEFORE any npm publish.
    const firstSourceName = manifest.packages[0]!.correspondingSource.filename;
    const savedSource = remoteFiles.get(firstSourceName)!;
    remoteFiles.delete(firstSourceName);
    const publishedOnMissing: string[] = [];
    await expect(
      publishPrograms(assets, output, {
        testHooks: {
          sourceReadbackBase: sourceBase,
          registryBase,
          publishArchive: (_archive, pkg) => publishedOnMissing.push(pkg.name),
        },
      }),
    ).rejects.toThrow(/HTTP 404/);
    expect(publishedOnMissing).toEqual([]);

    // 2. Tampered durable source asset aborts BEFORE any npm publish.
    const tampered = new Uint8Array(savedSource);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    remoteFiles.set(firstSourceName, tampered);
    await expect(
      publishPrograms(assets, output, {
        testHooks: {
          sourceReadbackBase: sourceBase,
          registryBase,
          publishArchive: (_archive, pkg) => publishedOnMissing.push(pkg.name),
        },
      }),
    ).rejects.toThrow(/corresponding source SHA-256 differs/);
    expect(publishedOnMissing).toEqual([]);
    remoteFiles.set(firstSourceName, savedSource);

    // 3. Simulated partial npm publish + resumable retry re-verifies durable source readback.
    const attempt1Published: string[] = [];
    await expect(
      publishPrograms(assets, output, {
        testHooks: {
          sourceReadbackBase: sourceBase,
          registryBase,
          publishArchive: (archive, pkg) => {
            if (attempt1Published.length === 1) throw new Error("simulated npm network drop");
            attempt1Published.push(pkg.name);
            npmRegistry.set(new URL(pkg.url).pathname.slice(1), readFileSync(archive));
          },
        },
      }),
    ).rejects.toThrow(/simulated npm network drop/);
    expect(attempt1Published).toEqual(["@waffle-os/coreutils"]);

    const requestsBeforeRetry = sourceRequests.length;
    const attempt2Published: string[] = [];
    await publishPrograms(assets, output, {
      testHooks: {
        sourceReadbackBase: sourceBase,
        registryBase,
        publishArchive: (archive, pkg) => {
          attempt2Published.push(pkg.name);
          npmRegistry.set(new URL(pkg.url).pathname.slice(1), readFileSync(archive));
        },
      },
    });
    expect(sourceRequests.length).toBeGreaterThan(requestsBeforeRetry);
    expect(attempt2Published).toEqual(["@waffle-os/fixture"]);
    expect(finalReceipt.schema).toBe("waffle-program-release/3");
    expect(finalReceipt.assetBase).toBe("https://registry.npmjs.org");
    expect(JSON.parse(readFileSync(join(output, npmProgramReceipt), "utf8"))).toEqual(finalReceipt);

    // 4. Pre-gate schema-2 manifest is refused fail-closed.
    const preGateAssets = join(root, "pre-gate");
    mkdirSync(preGateAssets, { recursive: true });
    writeFileSync(
      join(preGateAssets, "program-release.json"),
      JSON.stringify({ ...manifest, schema: "waffle-program-release/2" }),
    );
    expect(() => packPrograms(preGateAssets, join(root, "pre-gate-npm"))).toThrow(
      /Refusing pre-gate or unsupported manifest schema/,
    );

    // 5. Manifest-only archive with recomputed manifestSha256 and archiveSha256 is refused before publish.
    const fakeAssets = join(root, "manifest-only-assets");
    mkdirSync(fakeAssets, { recursive: true });
    const firstPkg = manifest.packages[0]!;
    const realManifest = verifyCorrespondingSourceArchive(
      join(assets, firstPkg.correspondingSource.filename),
      firstPkg.name,
      firstPkg.correspondingSource,
      firstPkg.artifacts,
      firstPkg.spdx,
    );
    const emptyManifest: CorrespondingSourceManifest = {
      ...realManifest,
      patches: [],
      buildInputs: [],
      licenseFiles: [],
      dependencyArchives: [],
      cargoVendorConfig: null,
      transformerReceipt: null,
      upstreamPayloads: [],
    };
    const emptyManifestBytes = Buffer.from(`${JSON.stringify(emptyManifest, null, 2)}\n`);
    const fakeTar = createDeterministicTarGz([
      { path: "source-manifest.json", bytes: emptyManifestBytes, mode: 0o644 },
    ]);
    const fakeSha = identity(fakeTar).sha256;
    const fakeFilename = sourceArchiveFilename(firstPkg.name, fakeSha);
    cpSync(assets, fakeAssets, { recursive: true });
    writeFileSync(join(fakeAssets, fakeFilename), fakeTar);
    const fakePackages = manifest.packages.map((pkg, idx) =>
      idx === 0
        ? {
            ...pkg,
            correspondingSource: {
              ...pkg.correspondingSource,
              filename: fakeFilename,
              url: `${manifest.assetBase}/${fakeFilename}`,
              bytes: fakeTar.length,
              sha256: fakeSha,
              manifestSha256: identity(emptyManifestBytes).sha256,
            },
          }
        : pkg,
    );
    const fakeReleaseManifest: ReleaseManifest = { ...manifest, packages: fakePackages };
    writeFileSync(
      join(fakeAssets, "program-release.json"),
      `${JSON.stringify(fakeReleaseManifest, null, 2)}\n`,
    );
    writeFileSync(
      join(fakeAssets, "SOURCE-SHA256SUMS"),
      formatSourceSums(fakePackages.map((pkg) => pkg.correspondingSource)),
    );
    const publishedOnFake: string[] = [];
    await expect(
      publishPrograms(fakeAssets, join(root, "fake-out.json"), {
        testHooks: {
          sourceReadbackBase: sourceBase,
          registryBase,
          publishArchive: (_archive, pkg) => publishedOnFake.push(pkg.name),
        },
      }),
    ).rejects.toThrow(/corresponding source has no build inputs/);
    expect(publishedOnFake).toEqual([]);
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
