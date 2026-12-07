import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { programBytesIdentity, transformationSourceIdentity } from "./program-derivation.ts";
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programOptimizer,
} from "./program-optimize.ts";
import {
  familySnapshotSpecs,
  populateProgramSnapshot,
  restoreProgramSnapshot,
  verifyProgramSnapshot,
} from "./program-staged-cache.ts";
import type { StagedProgramFamily } from "./program-staged-cache-key.ts";
import { sha256 } from "./staged-cache-primitives.ts";

// Minimal valid WebAssembly module without a name section (`\0asm\x01\0\0\0`).
const minimalWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function withScratch(fn: (root: string) => void): void {
  const root = mkdtempSync(resolve(tmpdir(), "waffle-program-staged-"));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function seedFamilyWorkspace(root: string, family: StagedProgramFamily) {
  const spec = familySnapshotSpecs[family];
  const pkgRoot = resolve(root, "workspace", spec.packageDir);
  const rawDir = resolve(root, "workspace", spec.rawDir);
  const distDir = resolve(pkgRoot, "dist");
  const nativeDir = spec.native ? resolve(root, "workspace", spec.native.directory) : undefined;
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });

  const artifactFiles: string[] = [];
  for (const program of spec.rawPrograms) {
    const rawBytes = Buffer.concat([minimalWasm, Buffer.from([])]);
    const rawPath = resolve(rawDir, program.rawFile);
    writeFileSync(rawPath, rawBytes);
    if (spec.usesLocales) {
      writeFileSync(`${rawPath}.locales.json`, JSON.stringify({ program: program.name }) + "\n");
    }
    const inputId = programBytesIdentity(rawBytes);
    const outputId = programBytesIdentity(minimalWasm);
    const receipt = {
      operation: "optimize-and-strip-program",
      input: inputId,
      output: outputId,
      transformer: {
        commit: "a".repeat(40),
        ...transformationSourceIdentity(),
      },
      operations: [
        {
          format: 1,
          stage: "wasm-opt-before-name-strip",
          input: inputId,
          output: outputId,
          optimizer: {
            policy: programOptimizationPolicy,
            version: programOptimizer.version,
            sha256: programOptimizer.linuxX64Sha256,
            flags: Array.from(programOptimizationFlags),
            environment: programOptimizationEnvironment,
          },
          producerReceipt: null,
        },
        {
          operation: "strip-wasm-name-sections",
          input: outputId,
          output: outputId,
        },
      ],
    };
    writeFileSync(resolve(distDir, `${program.name}.wasm`), minimalWasm);
    writeFileSync(resolve(distDir, `${program.name}.wasm.gz`), gzipSync(minimalWasm));
    writeFileSync(resolve(distDir, `${program.name}.wasm.br`), brotliCompressSync(minimalWasm));
    writeFileSync(
      resolve(distDir, `${program.name}-program.json`),
      JSON.stringify(receipt, null, 2) + "\n",
    );
    artifactFiles.push(`dist/${program.name}.wasm`, `dist/${program.name}-program.json`);
  }
  if (!spec.excludeNotices) {
    const noticeName = family === "ripgrep" ? "rg.NOTICES.txt" : "THIRD_PARTY_NOTICES.txt";
    writeFileSync(resolve(distDir, noticeName), "notices\n");
    artifactFiles.push(`dist/${noticeName}`);
  } else {
    artifactFiles.push("dist/THIRD_PARTY_NOTICES.txt");
  }
  writeFileSync(
    resolve(pkgRoot, "package-artifacts.json"),
    JSON.stringify({ files: artifactFiles }, null, 2) + "\n",
  );
  if (spec.native && nativeDir) {
    mkdirSync(nativeDir, { recursive: true });
    const exeBytes = Buffer.from("#!/bin/sh\necho ok\n");
    writeFileSync(resolve(nativeDir, spec.native.executable), exeBytes);
    if (spec.native.receipt) {
      writeFileSync(
        resolve(nativeDir, spec.native.receipt),
        JSON.stringify({ executableSha256: sha256(exeBytes) }, null, 2) + "\n",
      );
    }
  }
  return { pkgRoot, rawDir, distDir, nativeDir, snapshotDir: resolve(root, "snapshot", family) };
}

test("populate and restore round-trips C+native, Rust+public, and Rust+locales families cleanly", () => {
  for (const family of ["tar", "awk", "ripgrep", "diffutils", "jq", "sed", "findutils"] as const) {
    withScratch((root) => {
      const fixture = seedFamilyWorkspace(root, family);
      const opts = {
        root: resolve(root, "workspace"),
        verifier: () => ({}),
        localeProof: () => ({}),
      };

      const populated = populateProgramSnapshot(family, fixture.snapshotDir, opts);
      expect(populated.length, family).toBeGreaterThan(0);

      // Poison workspace paths with stale files; restore must clear and replace them.
      writeFileSync(resolve(fixture.distDir, "stale.wasm"), "stale");
      writeFileSync(resolve(fixture.rawDir, "stale.tmp"), "stale");

      const restored = restoreProgramSnapshot(family, fixture.snapshotDir, opts);
      expect(restored.toSorted()).toEqual(populated.toSorted());
      expect(existsSync(resolve(fixture.distDir, "stale.wasm"))).toBe(false);
      expect(existsSync(resolve(fixture.rawDir, "stale.tmp"))).toBe(false);

      const spec = familySnapshotSpecs[family];
      if (spec.recreatePublic) {
        const publicDir = resolve(fixture.pkgRoot, "public/programs");
        for (const entry of restored) {
          const rel = entry.slice("dist/".length);
          expect(readFileSync(resolve(publicDir, rel))).toEqual(
            readFileSync(resolve(fixture.distDir, rel)),
          );
        }
      }
      if (spec.native && fixture.nativeDir) {
        const mode = statSync(resolve(fixture.nativeDir, spec.native.executable)).mode & 0o777;
        expect(mode & 0o111, family).toBe(0o111);
      }
    });
  }
});

test("verification fails closed on missing companions, symlinks, raw mismatches, and corrupt native receipts", () => {
  withScratch((root) => {
    const fixture = seedFamilyWorkspace(root, "tar");
    const opts = {
      root: resolve(root, "workspace"),
      verifier: () => ({}),
    };
    populateProgramSnapshot("tar", fixture.snapshotDir, opts);

    // 1. Missing .br companion fails closed.
    const brPath = resolve(fixture.snapshotDir, "dist/tar.wasm.br");
    const brBytes = readFileSync(brPath);
    rmSync(brPath);
    expect(() => verifyProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(
      /inventory mismatch/,
    );
    writeFileSync(brPath, brBytes);

    // 2. Symlink in dist/ fails closed.
    const noticePath = resolve(fixture.snapshotDir, "dist/THIRD_PARTY_NOTICES.txt");
    const noticeBytes = readFileSync(noticePath);
    rmSync(noticePath);
    symlinkSync(resolve(fixture.snapshotDir, "dist/tar-program.json"), noticePath);
    expect(() => verifyProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(/regular file/);
    rmSync(noticePath);
    writeFileSync(noticePath, noticeBytes);

    // 3. Corrupt native receipt hash fails closed.
    const nativeReceipt = resolve(fixture.snapshotDir, "native/tar.json");
    const nativeReceiptBytes = readFileSync(nativeReceipt);
    writeFileSync(nativeReceipt, JSON.stringify({ executableSha256: "0".repeat(64) }));
    expect(() => verifyProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(
      /native executable hash does not match receipt/,
    );
    writeFileSync(nativeReceipt, nativeReceiptBytes);

    // 4. Raw guest mismatch fails closed even when workspace has pre-populated files.
    const rawPath = resolve(fixture.snapshotDir, "raw/tar.wasm");
    writeFileSync(rawPath, Buffer.concat([minimalWasm, Buffer.from([0x00])]));
    expect(() => restoreProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(
      /raw guest does not match staged receipt input/,
    );
  });
});

test("verification rejects non-disjoint snapshot directory and notices cached for excludeNotices families", () => {
  withScratch((root) => {
    const fixture = seedFamilyWorkspace(root, "sed");
    const opts = {
      root: resolve(root, "workspace"),
      verifier: () => ({}),
      localeProof: () => ({}),
    };
    expect(() =>
      populateProgramSnapshot("sed", resolve(fixture.pkgRoot, "dist/nested"), opts),
    ).toThrow(/must be disjoint/);

    populateProgramSnapshot("sed", fixture.snapshotDir, opts);
    writeFileSync(resolve(fixture.snapshotDir, "dist/THIRD_PARTY_NOTICES.txt"), "stale");
    expect(() => verifyProgramSnapshot("sed", fixture.snapshotDir, opts)).toThrow(
      /inventory mismatch/,
    );
  });
});
