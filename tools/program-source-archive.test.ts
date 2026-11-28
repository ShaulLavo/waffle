import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { collectPackageSpdxClosure } from "./program-license-closure.ts";
import {
  buildCorrespondingSourceArchive,
  createDeterministicTarGz,
  reconstructFromSourceArchive,
  sourceArchiveFilename,
  verifyCorrespondingSourceArchive,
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
  });
});
