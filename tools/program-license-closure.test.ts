import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  collectPackageSpdxClosure,
  resolvePackageLicensePolicy,
  verifyPackedSpdxClosure,
} from "./program-license-closure.ts";

const repository = resolve(import.meta.dirname, "..");
let scratch = "";

beforeAll(() => {
  mkdirSync(resolve(repository, ".build"), { recursive: true });
  scratch = mkdtempSync(resolve(repository, ".build/license-closure-"));
});

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("artifact-level SPDX license closure", () => {
  test("real coreutils Cargo metadata resolves dual Apache-2.0 OR GPL-2.0-only to strict permissive branch", () => {
    const coreutilsDir = resolve(repository, "packages/coreutils");
    const packed = resolve(scratch, "coreutils-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(coreutilsDir, "LICENSE"), resolve(packed, "LICENSE"));
    const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/ls.wasm"), wasm);
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), "# notices\nMIT\n");
    const artifacts = [
      { path: "dist/ls.wasm", bytes: wasm.length, sha256: sha256(wasm) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt")).length,
        sha256: sha256(readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"))),
      },
    ];
    const closure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/coreutils",
      packageDirectory: "coreutils",
      sourceRoot: coreutilsDir,
      packedRoot: packed,
      manifest: JSON.parse(readFileSync(resolve(coreutilsDir, "package.json"), "utf8")),
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });
    expect(closure.policy).toBe("permissive");
    expect(closure.category).toBe("permissive");
    expect(closure.inBaseClosure).toBe(true);
    expect(closure.components.some((c) => c.role === "cargo-dependency")).toBe(true);
    expect(closure.selectedBranches).not.toContain("GPL-2.0-only");
    expect(closure.selectedBranches).toContain("MIT");
    expect(closure.artifacts).toHaveLength(2);
    expect(closure.artifacts[0]?.effectiveSpdx).toBe(closure.effectiveSpdx);

    verifyPackedSpdxClosure(
      packed,
      "@waffle-os/coreutils",
      closure,
      artifacts,
      true,
      new Set(),
      "coreutils",
    );
  });

  test("diffutils GPL-3.0-or-later fails closed by default and succeeds only with explicit opt-in", () => {
    const diffutilsDir = resolve(repository, "packages/diffutils");
    const packed = resolve(scratch, "diffutils-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(diffutilsDir, "LICENSE"), resolve(packed, "LICENSE"));
    cpSync(resolve(diffutilsDir, "LICENSE.gnu"), resolve(packed, "LICENSE.gnu"));
    const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/diff.wasm"), wasm);
    const artifacts = [{ path: "dist/diff.wasm", bytes: wasm.length, sha256: sha256(wasm) }];
    const manifest = JSON.parse(readFileSync(resolve(diffutilsDir, "package.json"), "utf8"));

    expect(() =>
      collectPackageSpdxClosure({
        repoRoot: repository,
        packageName: "@waffle-os/diffutils",
        packageDirectory: "diffutils",
        sourceRoot: diffutilsDir,
        packedRoot: packed,
        manifest,
        artifacts,
        inBaseClosure: false,
        allowCopyleftFamilies: new Set(),
      }),
    ).toThrow(/no permitted SPDX branch.*permissive.*GPL-3\.0-or-later/);

    const optedIn = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/diffutils",
      packageDirectory: "diffutils",
      sourceRoot: diffutilsDir,
      packedRoot: packed,
      manifest,
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(["diffutils"]),
    });
    expect(optedIn.policy).toBe("copyleft-opt-in");
    expect(optedIn.category).toBe("copyleft");
    expect(optedIn.selectedBranches).toContain("GPL-3.0-or-later");
    expect(optedIn.licenseTexts.map((t) => t.path)).toContain("LICENSE.gnu");

    // Removing LICENSE.gnu fails packed verification
    rmSync(resolve(packed, "LICENSE.gnu"));
    expect(() =>
      verifyPackedSpdxClosure(
        packed,
        "@waffle-os/diffutils",
        optedIn,
        artifacts,
        false,
        new Set(["diffutils"]),
        "diffutils",
      ),
    ).toThrow(/Missing required license text: LICENSE\.gnu/);
  });

  test("base closure forbids copyleft opt-in and rejects tampered license text", () => {
    expect(() =>
      resolvePackageLicensePolicy("@waffle-os/grep", "grep", true, new Set(["grep"])),
    ).toThrow(/Copyleft opt-in is forbidden.*@waffle-os\/base/);

    const grepDir = resolve(repository, "packages/grep");
    const packed = resolve(scratch, "grep-packed");
    mkdirSync(resolve(packed, "licenses"), { recursive: true });
    cpSync(resolve(grepDir, "LICENSE"), resolve(packed, "LICENSE"));
    cpSync(
      resolve(grepDir, "licenses/LICENSE.freebsd-grep"),
      resolve(packed, "licenses/LICENSE.freebsd-grep"),
    );
    const closure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/grep",
      packageDirectory: "grep",
      sourceRoot: grepDir,
      packedRoot: packed,
      manifest: JSON.parse(readFileSync(resolve(grepDir, "package.json"), "utf8")),
      artifacts: [],
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });
    expect(closure.selectedBranches).toEqual(["BSD-2-Clause", "MIT"]);
    writeFileSync(resolve(packed, "licenses/LICENSE.freebsd-grep"), "tampered\n");
    expect(() =>
      verifyPackedSpdxClosure(packed, "@waffle-os/grep", closure, [], true, new Set(), "grep"),
    ).toThrow(/license text (size|hash) differs/);
  });
});
