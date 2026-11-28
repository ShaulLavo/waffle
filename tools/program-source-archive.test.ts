import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { collectPackageSpdxClosure } from "./program-license-closure.ts";
import {
  buildCorrespondingSourceArchive,
  createDeterministicTarGz,
  ensurePinnedUpstreamPayloads,
  prepareExtractedOfflineBuild,
  readDeterministicTarGz,
  reconstructFromSourceArchive,
  sourceArchiveFilename,
  verifyCorrespondingSourceArchive,
  verifyCorrespondingSourceBytes,
  type CorrespondingSourceManifest,
  type CorrespondingSourceReceipt,
} from "./program-source-archive.ts";

const repository = resolve(import.meta.dirname, "..");
let scratch = "";

beforeAll(() => {
  mkdirSync(resolve(repository, ".build"), { recursive: true });
  scratch = mkdtempSync(resolve(repository, ".build/source-archive-test-"));
});

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8" }).trim();
}

describe("content-addressed corresponding source archive", () => {
  test("produces bit-for-bit reproducible archives, verifies readback, and demonstrates independent reconstruction", () => {
    const repo = resolve(scratch, "fixture-repo");
    const pkgDir = resolve(repo, "packages/demo");
    mkdirSync(resolve(pkgDir, "patches"), { recursive: true });
    mkdirSync(resolve(pkgDir, "scripts"), { recursive: true });
    mkdirSync(resolve(pkgDir, "src"), { recursive: true });

    const upstreamFile = Buffer.from("line-1\noriginal-body\n", "utf8");
    const upstreamTar = createDeterministicTarGz([
      { path: "upstream-1.0/main.txt", bytes: upstreamFile, mode: 0o644 },
    ]);
    const upstreamPath = resolve(scratch, "upstream-1.0.tar.gz");
    writeFileSync(upstreamPath, upstreamTar);
    const upstreamSha = sha256(upstreamTar);

    const patchText = [
      "--- a/main.txt",
      "+++ b/main.txt",
      "@@ -1,2 +1,2 @@",
      " line-1",
      "-original-body",
      "+patched-wasi-body",
      "",
    ].join("\n");
    writeFileSync(resolve(pkgDir, "patches/wasi.patch"), patchText);
    const patchSha = sha256(patchText);

    const mitLicense =
      "MIT License\n\nCopyright (c) 2026 Shaul Lavo\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n";
    writeFileSync(resolve(pkgDir, "LICENSE"), mitLicense);
    writeFileSync(
      resolve(pkgDir, "package.json"),
      JSON.stringify({ name: "@waffle-os/demo", version: "0.0.0", license: "MIT" }, null, 2) + "\n",
    );
    writeFileSync(
      resolve(pkgDir, "sources.lock.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          upstream: {
            name: "demo-upstream",
            version: "1.0.0",
            repository: "https://example.invalid/demo",
            revision: "1".repeat(40),
            archive: "https://example.invalid/demo/upstream-1.0.tar.gz",
            archiveSha256: upstreamSha,
            license: "MIT",
          },
          patch: { path: "patches/wasi.patch", sha256: patchSha },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      resolve(pkgDir, "scripts/build.ts"),
      "export function transform(input: string) { return `BUILT:${input}`; }\n",
    );
    writeFileSync(resolve(pkgDir, "src/index.ts"), "export const demo = true;\n");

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
    const tree = git(repo, ["rev-parse", "HEAD:packages/demo"]);

    const builtBytes = Buffer.from("BUILT:line-1\npatched-wasi-body\n", "utf8");
    const packed = resolve(scratch, "demo-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    writeFileSync(resolve(packed, "LICENSE"), mitLicense);
    writeFileSync(resolve(packed, "dist/demo.out"), builtBytes);

    const artifacts = [
      { path: "dist/demo.out", bytes: builtBytes.length, sha256: sha256(builtBytes) },
    ];
    const spdx = collectPackageSpdxClosure({
      repoRoot: repo,
      packageName: "@waffle-os/demo",
      packageDirectory: "demo",
      sourceRoot: pkgDir,
      packedRoot: packed,
      manifest: JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8")),
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    });

    const outA = resolve(scratch, "out-a");
    const outB = resolve(scratch, "out-b");
    const buildOpts = {
      repoRoot: repo,
      packageName: "@waffle-os/demo",
      sourceDirectory: "packages/demo",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      spdx,
      artifacts,
      assetBase: "https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99",
      upstreamPayloads: [
        {
          name: "upstream-1.0.tar.gz",
          path: upstreamPath,
          expectedSha256: upstreamSha,
          sourceUrl: "https://example.invalid/demo/upstream-1.0.tar.gz",
        },
      ],
    };

    const receiptA = buildCorrespondingSourceArchive({ ...buildOpts, destinationDir: outA });
    const receiptB = buildCorrespondingSourceArchive({ ...buildOpts, destinationDir: outB });

    expect(receiptA).toEqual(receiptB);
    expect(receiptA.filename).toBe(sourceArchiveFilename("@waffle-os/demo", receiptA.sha256));
    const archivePath = resolve(outA, receiptA.filename);
    expect(readFileSync(archivePath)).toEqual(readFileSync(resolve(outB, receiptB.filename)));

    // Independent reconstruction in an isolated directory using ONLY the extracted source archive.
    reconstructFromSourceArchive(
      archivePath,
      "@waffle-os/demo",
      receiptA,
      artifacts,
      (extractedRoot) => {
        const work = resolve(extractedRoot, "reconstruct-work");
        mkdirSync(work, { recursive: true });
        execFileSync("tar", [
          "-xzf",
          resolve(extractedRoot, "upstream/upstream-1.0.tar.gz"),
          "-C",
          work,
        ]);
        const upstreamDir = resolve(work, "upstream-1.0");
        execFileSync(
          "git",
          ["apply", resolve(extractedRoot, "repo/packages/demo/patches/wasi.patch")],
          { cwd: upstreamDir, env: { ...process.env, GIT_CEILING_DIRECTORIES: work } },
        );
        const patched = readFileSync(resolve(upstreamDir, "main.txt"), "utf8");
        return { "dist/demo.out": Buffer.from(`BUILT:${patched}`, "utf8") };
      },
    );

    // Negative gate: tampered artifact hash fails readback.
    expect(() =>
      verifyCorrespondingSourceArchive(archivePath, "@waffle-os/demo", receiptA, [
        { path: "dist/demo.out", bytes: builtBytes.length, sha256: "0".repeat(64) },
      ]),
    ).toThrow(/artifact bindings differ/);

    // Negative gate: tampered archive bytes fail readback.
    const tampered = resolve(scratch, receiptA.filename);
    const badBytes = Buffer.from(readFileSync(archivePath));
    badBytes[badBytes.length - 1] = (badBytes[badBytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(tampered, badBytes);
    expect(() =>
      verifyCorrespondingSourceArchive(tampered, "@waffle-os/demo", receiptA, artifacts),
    ).toThrow(/corresponding source SHA-256 differs/);

    // Negative gate: manifest-only archive with recomputed manifestSha256 and archiveSha256 is rejected.
    const realManifest = verifyCorrespondingSourceArchive(
      archivePath,
      "@waffle-os/demo",
      receiptA,
      artifacts,
      spdx,
    );
    const strippedManifest: CorrespondingSourceManifest = {
      ...realManifest,
      patches: [],
      buildInputs: [],
      licenseFiles: [],
      dependencyArchives: [],
      cargoVendorConfig: null,
      transformerReceipt: null,
      upstreamPayloads: [],
    };
    const strippedManifestBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`);
    const manifestOnlyTar = createDeterministicTarGz([
      { path: "source-manifest.json", bytes: strippedManifestBytes, mode: 0o644 },
    ]);
    const manifestOnlySha = sha256(manifestOnlyTar);
    const manifestOnlyReceipt: CorrespondingSourceReceipt = {
      ...receiptA,
      filename: sourceArchiveFilename("@waffle-os/demo", manifestOnlySha),
      url: `https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/demo", manifestOnlySha)}`,
      bytes: manifestOnlyTar.length,
      sha256: manifestOnlySha,
      manifestSha256: sha256(strippedManifestBytes),
    };
    expect(() =>
      verifyCorrespondingSourceBytes(
        manifestOnlyTar,
        "@waffle-os/demo",
        manifestOnlyReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/corresponding source has no build inputs/);
    expect(() =>
      verifyCorrespondingSourceBytes(
        manifestOnlyTar,
        "@waffle-os/demo",
        manifestOnlyReceipt,
        artifacts,
        spdx,
        { repoRoot: repo, sourceDirectory: "packages/demo" },
      ),
    ).toThrow(/corresponding source has no build inputs/);
  });

  test("real git corresponding-source archive packs all 56 npm dependency archives and rejects spoofed nested tarballs", () => {
    const gitDir = resolve(repository, "packages/git");
    const packed = resolve(scratch, "git-source-packed");
    mkdirSync(packed, { recursive: true });
    cpSync(resolve(gitDir, "LICENSE"), resolve(packed, "LICENSE"));
    const commit = git(repository, ["rev-parse", "HEAD"]);
    const tree = git(repository, ["rev-parse", "HEAD:packages/git"]);
    const manifest = JSON.parse(readFileSync(resolve(gitDir, "package.json"), "utf8"));
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/git",
      packageDirectory: "git",
      sourceRoot: gitDir,
      packedRoot: packed,
      manifest,
      artifacts: [],
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    });
    const outDir = resolve(scratch, "git-source-out");
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/git",
      sourceDirectory: "packages/git",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest,
      spdx,
      artifacts: [],
      destinationDir: outDir,
      assetBase: "https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99",
    });
    const archivePath = resolve(outDir, receipt.filename);
    const verified = verifyCorrespondingSourceArchive(
      archivePath,
      "@waffle-os/git",
      receipt,
      [],
      spdx,
      {
        repoRoot: repository,
        sourceDirectory: "packages/git",
      },
    );
    const npmArchives = verified.dependencyArchives.filter((item) => item.ecosystem === "npm");
    expect(npmArchives.length).toBe(56);

    // Negative gate: replacing a nested npm .tar.gz with spoofed package.json and recomputing all outer hashes fails closed.
    const entries = readDeterministicTarGz(readFileSync(archivePath));
    const targetDep = npmArchives[0]!;
    const slug = targetDep.path.slice("deps/npm/".length, -".tar.gz".length);
    const spoofedNested = createDeterministicTarGz([
      {
        path: `${slug}/package.json`,
        bytes: Buffer.from(
          JSON.stringify({ name: "spoofed-pkg", version: "9.9.9", license: "MIT" }),
        ),
        mode: 0o644,
      },
    ]);
    entries.set(targetDep.path, spoofedNested);
    const forgedManifest: CorrespondingSourceManifest = {
      ...verified,
      dependencyArchives: verified.dependencyArchives.map((item) =>
        item.path === targetDep.path
          ? { ...item, bytes: spoofedNested.length, sha256: sha256(spoofedNested) }
          : item,
      ),
    };
    const forgedManifestBytes = Buffer.from(`${JSON.stringify(forgedManifest, null, 2)}\n`);
    entries.set("source-manifest.json", forgedManifestBytes);
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    );
    const forgedSha = sha256(forgedOuter);
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/git", forgedSha),
      url: `https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/git", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(forgedManifestBytes),
    };
    expect(() =>
      verifyCorrespondingSourceBytes(forgedOuter, "@waffle-os/git", forgedReceipt, [], spdx),
    ).toThrow(/nested npm name mismatch/);
  }, 60_000);

  test("real sed corresponding-source archive retains locales and vendored Cargo crates and rejects spoofed nested crates", () => {
    const sedDir = resolve(repository, "packages/sed");
    const packed = resolve(scratch, "sed-source-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(sedDir, "LICENSE"), resolve(packed, "LICENSE"));

    const fullRebuild =
      process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1" ||
      process.env.WAFFLE_VERIFY_OFFLINE_SED_REBUILD === "1";
    const sedWasmPath = resolve(sedDir, "dist/sed.wasm");
    const wasmBytes =
      fullRebuild && existsSync(sedWasmPath)
        ? readFileSync(sedWasmPath)
        : Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/sed.wasm"), wasmBytes);
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), "# sed notices\nMIT\n");
    const noticeBytes = readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"));
    const artifacts = [
      { path: "dist/sed.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ];
    const commit = git(repository, ["rev-parse", "HEAD"]);
    const tree = git(repository, ["rev-parse", "HEAD:packages/sed"]);
    const pkgManifest = JSON.parse(readFileSync(resolve(sedDir, "package.json"), "utf8"));
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      packageDirectory: "sed",
      sourceRoot: sedDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });
    const outDir = resolve(scratch, "sed-source-out");
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      sourceDirectory: "packages/sed",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99",
    });

    const archivePath = resolve(outDir, receipt.filename);
    const extracted = resolve(scratch, "sed-offline-extracted");
    const { repoRoot, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/sed",
      receipt,
      artifacts,
      extracted,
      { repoRoot: repository, sourceDirectory: "packages/sed" },
    );
    const inputPaths = new Set(manifest.buildInputs.map((item) => item.path));
    expect(inputPaths.has("tools/program-locales/prepare.ts")).toBe(true);
    expect(inputPaths.has("tools/program-locales/rustc-wrapper.ts")).toBe(true);
    expect(inputPaths.has("packages/sed/Cargo.lock")).toBe(true);
    expect(manifest.cargoVendorConfig?.path).toBe("deps/cargo/config.toml");
    expect(
      manifest.dependencyArchives.filter((d) => d.ecosystem === "cargo").length,
    ).toBeGreaterThanOrEqual(60);

    // Negative gate: replacing a nested Cargo crate .tar.gz with bogus content and recomputing outer hashes fails closed.
    const outerEntries = readDeterministicTarGz(readFileSync(archivePath));
    const cargoDep = manifest.dependencyArchives.find((d) => d.ecosystem === "cargo")!;
    const cratePrefix = `${cargoDep.name}-${cargoDep.version}`;
    const bogusCrate = createDeterministicTarGz([
      {
        path: `${cratePrefix}/Cargo.toml`,
        bytes: Buffer.from('[package]\nname = "bogus"\nversion = "0.0.1"\n'),
        mode: 0o644,
      },
    ]);
    outerEntries.set(cargoDep.path, bogusCrate);
    const forgedManifest: CorrespondingSourceManifest = {
      ...manifest,
      dependencyArchives: manifest.dependencyArchives.map((item) =>
        item.path === cargoDep.path
          ? { ...item, bytes: bogusCrate.length, sha256: sha256(bogusCrate) }
          : item,
      ),
    };
    const forgedManifestBytes = Buffer.from(`${JSON.stringify(forgedManifest, null, 2)}\n`);
    outerEntries.set("source-manifest.json", forgedManifestBytes);
    const forgedOuter = createDeterministicTarGz(
      Array.from(outerEntries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    );
    const forgedSha = sha256(forgedOuter);
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/sed", forgedSha),
      url: `https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/sed", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(forgedManifestBytes),
    };
    expect(() =>
      verifyCorrespondingSourceBytes(forgedOuter, "@waffle-os/sed", forgedReceipt, artifacts, spdx),
    ).toThrow(/nested Cargo\.toml name mismatch/);

    // Prove offline Cargo graph + locale preparation succeed from extracted inputs with an empty CARGO_HOME.
    const emptyCargoHome = resolve(scratch, "empty-cargo-home");
    mkdirSync(emptyCargoHome, { recursive: true });
    const offlineEnv = { ...process.env, CARGO_HOME: emptyCargoHome };
    const metadataRaw = execFileSync(
      "cargo",
      [
        "metadata",
        "--offline",
        "--locked",
        "--format-version",
        "1",
        "--filter-platform",
        "wasm32-wasip1",
        "--manifest-path",
        resolve(repoRoot, "packages/sed/Cargo.toml"),
      ],
      { cwd: repoRoot, env: offlineEnv, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    const metadata = JSON.parse(metadataRaw) as { packages: unknown[] };
    expect(metadata.packages.length).toBeGreaterThanOrEqual(60);

    execFileSync(
      "node",
      [
        "-e",
        `
          import { verifySedSource } from "./packages/sed/scripts/sed-source.ts";
          import { prepareProgramLocales } from "./tools/program-locales/prepare.ts";
          import { resolve } from "node:path";
          verifySedSource(resolve("packages/sed"));
          prepareProgramLocales({
            root: process.cwd(),
            program: "sed",
            manifest: resolve("packages/sed/Cargo.toml"),
            env: { ...process.env, CARGO_TARGET_DIR: resolve(".build/sed") },
          });
        `,
      ],
      { cwd: repoRoot, env: offlineEnv, stdio: "pipe" },
    );

    if (fullRebuild) {
      execFileSync("node", [resolve(repoRoot, "packages/sed/scripts/build-sed.ts")], {
        cwd: repoRoot,
        env: offlineEnv,
        stdio: "inherit",
        timeout: 300_000,
      });
      const rebuilt = readFileSync(resolve(repoRoot, "packages/sed/dist/sed.wasm"));
      expect(rebuilt.length).toBeGreaterThan(10_000);
      if (existsSync(sedWasmPath)) {
        expect(sha256(rebuilt)).toBe(sha256(wasmBytes));
      }
    }
  }, 300_000);

  test("real coreutils archive retains root Cargo workspace members, ncurses clear inputs, and rebuilds offline with empty CARGO_HOME", async () => {
    const coreutilsDir = resolve(repository, "packages/coreutils");
    const packed = resolve(scratch, "coreutils-source-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    for (const rel of [
      "LICENSE",
      "clear/LICENSE.ncurses",
      "crates/du/LICENSE",
      "crates/echo/LICENSE",
      "provenance/LICENSE.uutils",
    ]) {
      mkdirSync(resolve(packed, rel, ".."), { recursive: true });
      cpSync(resolve(coreutilsDir, rel), resolve(packed, rel));
    }
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/echo.wasm"), wasmBytes);
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), "# coreutils notices\nMIT\n");
    const noticeBytes = readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"));
    const artifacts = [
      { path: "dist/echo.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ];
    const commit = git(repository, ["rev-parse", "HEAD"]);
    const tree = git(repository, ["rev-parse", "HEAD:packages/coreutils"]);
    const pkgManifest = JSON.parse(readFileSync(resolve(coreutilsDir, "package.json"), "utf8"));
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/coreutils",
      packageDirectory: "coreutils",
      sourceRoot: coreutilsDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });
    const upstreamPayloads = await ensurePinnedUpstreamPayloads(
      repository,
      commit,
      "packages/coreutils",
    );
    expect(upstreamPayloads.some((item) => item.name === "ncurses-6.6.tar.gz")).toBe(true);
    const outDir = resolve(scratch, "coreutils-source-out");
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/coreutils",
      sourceDirectory: "packages/coreutils",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99",
      upstreamPayloads,
    });

    const archivePath = resolve(outDir, receipt.filename);
    const extracted = resolve(scratch, "coreutils-offline-extracted");
    const { repoRoot, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/coreutils",
      receipt,
      artifacts,
      extracted,
      { repoRoot: repository, sourceDirectory: "packages/coreutils" },
    );
    const inputPaths = new Set(manifest.buildInputs.map((item) => item.path));
    expect(inputPaths.has("Cargo.toml")).toBe(true);
    expect(inputPaths.has("packages/findutils/Cargo.toml")).toBe(true);
    expect(inputPaths.has("packages/program-support/Cargo.toml")).toBe(true);
    expect(inputPaths.has("packages/process-consumer/Cargo.toml")).toBe(true);
    expect(inputPaths.has("packages/coreutils/crates/echo/Cargo.toml")).toBe(true);
    expect(inputPaths.has("packages/coreutils/clear/LICENSE.ncurses")).toBe(true);
    expect(inputPaths.has("packages/coreutils/clear/compat/termios.h")).toBe(true);
    expect(inputPaths.has("packages/coreutils/clear/patches/clear-wasi.patch")).toBe(true);
    expect(
      manifest.licenseFiles.some((item) => item.path === "licenses/clear/LICENSE.ncurses"),
    ).toBe(true);
    expect(
      manifest.upstreamPayloads.some((item) => item.path === "upstream/ncurses-6.6.tar.gz"),
    ).toBe(true);

    // Negative gate: omitting a root Cargo workspace member fails closed even with recomputed hashes.
    const entries = readDeterministicTarGz(readFileSync(archivePath));
    entries.delete("repo/packages/findutils/Cargo.toml");
    const strippedManifest: CorrespondingSourceManifest = {
      ...manifest,
      buildInputs: manifest.buildInputs.filter(
        (item) => item.path !== "packages/findutils/Cargo.toml",
      ),
    };
    const strippedBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`);
    entries.set("source-manifest.json", strippedBytes);
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    );
    const forgedSha = sha256(forgedOuter);
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/coreutils", forgedSha),
      url: `https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/coreutils", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(strippedBytes),
    };
    expect(() =>
      verifyCorrespondingSourceBytes(
        forgedOuter,
        "@waffle-os/coreutils",
        forgedReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/missing Cargo workspace member packages\/findutils\/Cargo\.toml/);

    // Prove offline root-workspace Cargo metadata succeeds with an empty CARGO_HOME.
    const emptyCargoHome = resolve(scratch, "coreutils-empty-cargo");
    mkdirSync(emptyCargoHome, { recursive: true });
    const offlineEnv = { ...process.env, CARGO_HOME: emptyCargoHome };
    const metadataRaw = execFileSync(
      "cargo",
      [
        "metadata",
        "--offline",
        "--locked",
        "--format-version",
        "1",
        "--filter-platform",
        "wasm32-wasip1",
        "--manifest-path",
        resolve(repoRoot, "packages/coreutils/Cargo.toml"),
      ],
      { cwd: repoRoot, env: offlineEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const metadata = JSON.parse(metadataRaw) as { packages: unknown[] };
    expect(metadata.packages.length).toBeGreaterThanOrEqual(80);

    if (process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1") {
      execFileSync("node", [resolve(repoRoot, "packages/coreutils/scripts/build-echo.ts")], {
        cwd: repoRoot,
        env: offlineEnv,
        stdio: "inherit",
        timeout: 300_000,
      });
      const rebuiltEcho = readFileSync(resolve(repoRoot, "packages/coreutils/dist/echo.wasm"));
      expect(rebuiltEcho.length).toBeGreaterThan(10_000);
      expect(existsSync(resolve(repoRoot, "packages/coreutils/dist/echo-program.json"))).toBe(true);
      expect(existsSync(resolve(repoRoot, "packages/coreutils/dist/echo-symbols.json"))).toBe(true);
    }
  }, 300_000);

  test("real opt-in C producer diffutils retains its pinned upstream tarball and rebuilds from extracted inputs", async () => {
    const diffDir = resolve(repository, "packages/diffutils");
    const packed = resolve(scratch, "diffutils-source-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(diffDir, "LICENSE"), resolve(packed, "LICENSE"));
    cpSync(resolve(diffDir, "LICENSE.gnu"), resolve(packed, "LICENSE.gnu"));
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/diff.wasm"), wasmBytes);
    const artifacts = [
      { path: "dist/diff.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
    ];
    const commit = git(repository, ["rev-parse", "HEAD"]);
    const tree = git(repository, ["rev-parse", "HEAD:packages/diffutils"]);
    const pkgManifest = JSON.parse(readFileSync(resolve(diffDir, "package.json"), "utf8"));
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/diffutils",
      packageDirectory: "diffutils",
      sourceRoot: diffDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(["diffutils"]),
    });

    const upstreamPayloads = await ensurePinnedUpstreamPayloads(
      repository,
      commit,
      "packages/diffutils",
    );
    expect(upstreamPayloads).toHaveLength(1);
    const outDir = resolve(scratch, "diffutils-source-out");
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/diffutils",
      sourceDirectory: "packages/diffutils",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99",
      upstreamPayloads,
    });

    const archivePath = resolve(outDir, receipt.filename);
    const extracted = resolve(scratch, "diffutils-offline-extracted");
    const { repoRoot, upstreamRoot, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/diffutils",
      receipt,
      artifacts,
      extracted,
      { repoRoot: repository, sourceDirectory: "packages/diffutils" },
    );
    expect(manifest.upstreamPayloads.some((p) => p.path === "upstream/diffutils-3.12.tar.xz")).toBe(
      true,
    );

    // Negative gate: forging a diffutils archive without its pinned upstream tarball fails closed even with recomputed hashes.
    const entries = readDeterministicTarGz(readFileSync(archivePath));
    entries.delete("upstream/diffutils-3.12.tar.xz");
    const strippedManifest: CorrespondingSourceManifest = {
      ...manifest,
      upstreamPayloads: [],
    };
    const strippedBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`);
    entries.set("source-manifest.json", strippedBytes);
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    );
    const forgedSha = sha256(forgedOuter);
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/diffutils", forgedSha),
      url: `https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/diffutils", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(strippedBytes),
    };
    expect(() =>
      verifyCorrespondingSourceBytes(
        forgedOuter,
        "@waffle-os/diffutils",
        forgedReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/missing pinned upstream payload diffutils-3\.12\.tar\.xz/);

    // Verify extracted upstream tarball unpacks and patches cleanly offline.
    const patchCheck = resolve(scratch, "diffutils-patch-check");
    mkdirSync(patchCheck, { recursive: true });
    execFileSync("tar", [
      "-xJf",
      resolve(upstreamRoot, "diffutils-3.12.tar.xz"),
      "--strip-components=1",
      "-C",
      patchCheck,
    ]);
    execFileSync("patch", ["--batch", "--forward", "-p1", "-d", patchCheck], {
      input: readFileSync(resolve(repoRoot, "packages/diffutils/patches/gnu-wasi.patch")),
    });

    if (process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1") {
      execFileSync("node", [resolve(repoRoot, "packages/diffutils/scripts/build-diffutils.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          WAFFLE_UPSTREAM_ARCHIVE: resolve(upstreamRoot, "diffutils-3.12.tar.xz"),
        },
        stdio: "inherit",
        timeout: 300_000,
      });
      expect(
        readFileSync(resolve(repoRoot, "packages/diffutils/dist/diff.wasm")).length,
      ).toBeGreaterThan(10_000);
      expect(
        readFileSync(resolve(repoRoot, "packages/diffutils/dist/cmp.wasm")).length,
      ).toBeGreaterThan(10_000);
    }
  }, 300_000);
});
