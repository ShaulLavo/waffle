import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  collectPackageSpdxClosure,
  embeddedLicenseMarkers,
  licenseMarkers,
  readScriptTemplates,
  resolvePackageLicensePolicy,
  verifyPackedSpdxClosure,
} from "./program-license-closure.ts";
import { wasiLibcNotices } from "./program-notices.ts";
import { readWasiLibcPin } from "./wasi-libc-install.ts";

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
    const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/ls.wasm"), wasm);
    writeFileSync(
      resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"),
      `# notices\nMIT\n${wasiLibcNotices()}`,
    );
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
    expect(closure.selectedBranches).toContain("X11-distribute-modifications-variant");
    expect(closure.licenseTexts.map((item) => item.path)).toContain("clear/LICENSE.ncurses");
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
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), wasiLibcNotices());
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
    for (const name of ["LICENSE.freebsd-grep", "wasi-libc-fts-musl-fts-COPYING.txt"])
      cpSync(resolve(grepDir, "licenses", name), resolve(packed, "licenses", name));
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
    // grep links wasi-libc's fts, which is BSD-3-Clause.
    expect(closure.selectedBranches).toEqual(["BSD-2-Clause", "BSD-3-Clause", "MIT"]);
    writeFileSync(resolve(packed, "licenses/LICENSE.freebsd-grep"), "tampered\n");
    expect(() =>
      verifyPackedSpdxClosure(packed, "@waffle-os/grep", closure, [], true, new Set(), "grep"),
    ).toThrow(/license text (size|hash) differs/);
  });

  test("real sed standalone Cargo workspace resolves all locked crates and fails closed without Cargo.lock", () => {
    const sedDir = resolve(repository, "packages/sed");
    const packed = resolve(scratch, "sed-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(sedDir, "LICENSE"), resolve(packed, "LICENSE"));
    const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/sed.wasm"), wasm);
    writeFileSync(
      resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"),
      `# sed notices\nMIT\n${wasiLibcNotices()}`,
    );
    const noticeBytes = readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"));
    const artifacts = [
      { path: "dist/sed.wasm", bytes: wasm.length, sha256: sha256(wasm) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ];
    const closure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      packageDirectory: "sed",
      sourceRoot: sedDir,
      packedRoot: packed,
      manifest: JSON.parse(readFileSync(resolve(sedDir, "package.json"), "utf8")),
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });
    const cargoComponents = closure.components.filter((c) => c.role === "cargo-dependency");
    expect(cargoComponents.length).toBeGreaterThanOrEqual(60);
    expect(cargoComponents.some((c) => c.name === "uucore")).toBe(true);
    expect(closure.category).toBe("permissive");
    expect(closure.selectedBranches).not.toContain("GPL-2.0-only");
    verifyPackedSpdxClosure(packed, "@waffle-os/sed", closure, artifacts, true, new Set(), "sed");

    // Standalone Cargo manifest missing Cargo.lock must fail closed, never silently skip.
    const noLockRepo = resolve(scratch, "sed-no-lock");
    const noLockPkg = resolve(noLockRepo, "packages/sed");
    mkdirSync(noLockPkg, { recursive: true });
    cpSync(resolve(sedDir, "Cargo.toml"), resolve(noLockPkg, "Cargo.toml"));
    cpSync(resolve(sedDir, "package.json"), resolve(noLockPkg, "package.json"));
    cpSync(resolve(sedDir, "LICENSE"), resolve(noLockPkg, "LICENSE"));
    expect(() =>
      collectPackageSpdxClosure({
        repoRoot: noLockRepo,
        packageName: "@waffle-os/sed",
        packageDirectory: "sed",
        sourceRoot: noLockPkg,
        packedRoot: packed,
        manifest: JSON.parse(readFileSync(resolve(noLockPkg, "package.json"), "utf8")),
        artifacts,
        inBaseClosure: true,
        allowCopyleftFamilies: new Set(),
      }),
    ).toThrow(/Standalone Cargo manifest.*missing its Cargo\.lock/);
  });

  test("real git package resolves exactly its bundled npm closure and expands overlapping direct children", () => {
    const gitDir = resolve(repository, "packages/git");
    const packed = resolve(scratch, "git-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(gitDir, "LICENSE"), resolve(packed, "LICENSE"));
    // The closure also reads the licence markers in the bundles it ships.
    for (const bundle of ["dist/git-cli.js", "dist/git-command.js"])
      cpSync(resolve(gitDir, bundle), resolve(packed, bundle));
    const markers = embeddedLicenseMarkers(packed);
    expect(markers.length).toBeGreaterThan(0);
    expect(markers.filter((marker) => /GPL-3|Apache/.test(marker.expression))).toEqual([]);
    const manifest = JSON.parse(readFileSync(resolve(gitDir, "package.json"), "utf8"));
    const closure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/git",
      packageDirectory: "git",
      sourceRoot: gitDir,
      packedRoot: packed,
      manifest,
      artifacts: [],
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(["git"]),
    });
    const npmDeps = closure.components.filter((c) => c.role === "npm-dependency");
    expect(npmDeps.length).toBe(40);
    expect(npmDeps.some((c) => c.name === "pako" && c.effectiveSpdx === "MIT AND Zlib")).toBe(true);
    expect(
      npmDeps.some((c) => c.name === "sha.js" && c.effectiveSpdx === "BSD-3-Clause AND MIT"),
    ).toBe(true);
    // isomorphic-git depends on these, but the bundles leave them out or replace them.
    for (const name of ["simple-get", "readable-stream", "clean-git-ref", "crc-32"])
      expect(npmDeps.some((c) => c.name === name)).toBe(false);
    expect(closure.category).toBe("copyleft");
    expect(closure.effectiveSpdx).toBe("BSD-3-Clause AND GPL-2.0-only AND ISC AND MIT AND Zlib");
    verifyPackedSpdxClosure(packed, "@waffle-os/git", closure, [], false, new Set(["git"]), "git");

    // Pre-seeded bundled entries must still expand overlapping direct dependencies.
    const overlapRoot = resolve(scratch, "overlap-npm-pkg");
    mkdirSync(resolve(overlapRoot, ".build"), { recursive: true });
    mkdirSync(resolve(overlapRoot, "node_modules/pkg-a"), { recursive: true });
    mkdirSync(resolve(overlapRoot, "node_modules/pkg-b"), { recursive: true });
    cpSync(resolve(gitDir, "LICENSE"), resolve(overlapRoot, "LICENSE"));
    cpSync(resolve(gitDir, "LICENSE"), resolve(overlapRoot, "node_modules/pkg-a/LICENSE"));
    cpSync(resolve(gitDir, "LICENSE"), resolve(overlapRoot, "node_modules/pkg-b/LICENSE"));
    writeFileSync(
      resolve(overlapRoot, "node_modules/pkg-a/package.json"),
      JSON.stringify({
        name: "pkg-a",
        version: "1.0.0",
        license: "MIT",
        dependencies: { "pkg-b": "1.0.0" },
      }),
    );
    writeFileSync(
      resolve(overlapRoot, "node_modules/pkg-b/package.json"),
      JSON.stringify({ name: "pkg-b", version: "1.0.0", license: "ISC" }),
    );
    writeFileSync(
      resolve(overlapRoot, ".build/test-inputs.json"),
      JSON.stringify(["node_modules/pkg-a/index.js"]),
    );
    const overlapClosure = collectPackageSpdxClosure({
      repoRoot: overlapRoot,
      packageName: "@waffle-os/overlap-npm",
      packageDirectory: "overlap-npm",
      sourceRoot: overlapRoot,
      packedRoot: overlapRoot,
      manifest: {
        name: "@waffle-os/overlap-npm",
        version: "0.0.0",
        license: "MIT",
        dependencies: { "pkg-a": "1.0.0" },
      },
      artifacts: [],
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    });
    const overlapDeps = overlapClosure.components
      .filter((c) => c.role === "npm-dependency")
      .map((c) => c.name);
    expect(overlapDeps).toEqual(["pkg-a", "pkg-b"]);
    expect(overlapClosure.selectedBranches).toEqual(["ISC", "MIT"]);

    // Missing npm dependency manifest must fail closed, never silently skip.
    const brokenDir = resolve(scratch, "broken-npm-pkg");
    mkdirSync(brokenDir, { recursive: true });
    cpSync(resolve(gitDir, "LICENSE"), resolve(brokenDir, "LICENSE"));
    expect(() =>
      collectPackageSpdxClosure({
        repoRoot: brokenDir,
        packageName: "@waffle-os/broken-npm",
        packageDirectory: "broken-npm",
        sourceRoot: brokenDir,
        packedRoot: brokenDir,
        manifest: {
          name: "@waffle-os/broken-npm",
          version: "0.0.0",
          license: "MIT",
          dependencies: { "nonexistent-waffle-dep-xyz": "1.0.0" },
        },
        artifacts: [],
        inBaseClosure: false,
        allowCopyleftFamilies: new Set(),
      }),
    ).toThrow(/missing npm dependency manifest for nonexistent-waffle-dep-xyz/);
  });

  test("a GPL-2.0-only closure refuses a bundled Apache-2.0 dependency", () => {
    const root = resolve(scratch, "gpl2-apache");
    mkdirSync(resolve(root, ".build"), { recursive: true });
    mkdirSync(resolve(root, "node_modules/apache-dep"), { recursive: true });
    cpSync(resolve(repository, "packages/git/LICENSE"), resolve(root, "LICENSE"));
    cpSync(
      resolve(repository, "packages/waffle/LICENSES/Apache-2.0.txt"),
      resolve(root, "node_modules/apache-dep/LICENSE"),
    );
    writeFileSync(
      resolve(root, "node_modules/apache-dep/package.json"),
      JSON.stringify({ name: "apache-dep", version: "1.0.0", license: "Apache-2.0" }),
    );
    writeFileSync(
      resolve(root, ".build/fixture-inputs.json"),
      JSON.stringify(["node_modules/apache-dep/index.js"]),
    );
    const collect = (license: string) =>
      collectPackageSpdxClosure({
        repoRoot: root,
        packageName: "@waffle-os/gpl2-apache",
        packageDirectory: "gpl2-apache",
        sourceRoot: root,
        packedRoot: root,
        manifest: { name: "@waffle-os/gpl2-apache", version: "0.0.0", license },
        artifacts: [],
        inBaseClosure: false,
        allowCopyleftFamilies: new Set(["gpl2-apache"]),
      });
    expect(() => collect("GPL-2.0-only")).toThrow(
      /GPL-2\.0-only cannot be combined with apache-dep \(Apache-2\.0\)/,
    );
    expect(collect("GPL-2.0-or-later").selectedBranches).toEqual(["Apache-2.0", "GPL-2.0-or-later"]);
  });

  test("licence markers come from parsed comments, compact or spaced, and other @license text is a notice", () => {
    const marker = "SPDX-License-Identifier: Apache-2.0";
    const markers = (text: string, path = "a.js") => licenseMarkers(path, text);
    expect(markers(`/* ${marker} */`)).toEqual(["Apache-2.0"]);
    expect(markers(`// ${marker}\nconst a = 1;`)).toEqual(["Apache-2.0"]);
    expect(markers("/*!SPDX-License-Identifier:Apache-2.0*/var a=1;")).toEqual(["Apache-2.0"]);
    expect(markers("/**\n * SPDX-License-Identifier: MIT OR Apache-2.0\n */")).toEqual([
      "(MIT OR Apache-2.0)",
    ]);
    expect(markers("/** @license LGPL-3.0-or-later */")).toEqual(["LGPL-3.0-or-later"]);
    expect(markers("/**\n * @license Apache-2.0\n * Copyright Google\n */")).toEqual(["Apache-2.0"]);
    // SPDX ids are recognised from the SPDX list, not from the release policy.
    expect(markers("/*! @license Beerware */")).toEqual(["Beerware"]);
    // Notices, not SPDX expressions.
    expect(markers("/*! @license React v17.0.2 */")).toEqual([]);
    expect(markers("/*! @license React-17.0.2 */")).toEqual([]);
    expect(markers("/**\n * @license\n * Lodash <https://lodash.com/>\n */")).toEqual([]);
    // A division, a regular expression after a block, a string and JSX text are code.
    expect(markers("obj.while()/2/*!SPDX-License-Identifier:Apache-2.0*/;")).toEqual(["Apache-2.0"]);
    expect(markers(`if(x){}/[/*] ${marker}*/.test(x);`)).toEqual([]);
    expect(markers(`export const s = "// ${marker}";`)).toEqual([]);
    expect(markers(`const p = <p>// ${marker}</p>;`, "a.jsx")).toEqual([]);
    expect(markers(`// ${marker}\nexport const one: number = 1;`, "a.ts")).toEqual(["Apache-2.0"]);
    expect(markers(`// ${marker}\nmodule.exports = 1;`, "a.cjs")).toEqual(["Apache-2.0"]);
    // An SPDX line must hold an SPDX expression, and a script must parse.
    expect(() => markers(`// ${marker} and more`)).toThrow(
      /a\.js declares SPDX-License-Identifier "Apache-2\.0 and more", which is not an SPDX expression/,
    );
    expect(() => markers("const = ;")).toThrow(/a\.js does not parse, so its licence comments cannot be read/);
  });

  test("a shipped script that embeds code under a licence the closure lacks is refused", () => {
    const root = resolve(scratch, "embedded-marker");
    mkdirSync(resolve(root, "dist"), { recursive: true });
    cpSync(resolve(repository, "packages/git/LICENSE"), resolve(root, "LICENSE"));
    const collectScript = (text: string) => {
      writeFileSync(resolve(root, "dist/bundle.js"), text);
      return collectPackageSpdxClosure({
        repoRoot: root,
        packageName: "@waffle-os/embedded-marker",
        packageDirectory: "embedded-marker",
        sourceRoot: root,
        packedRoot: root,
        manifest: { name: "@waffle-os/embedded-marker", version: "0.0.0", license: "GPL-2.0-only" },
        artifacts: [],
        inBaseClosure: false,
        allowCopyleftFamilies: new Set(["embedded-marker"]),
      });
    };
    const collect = (marker: string) =>
      collectScript(
        `/*!\n * Copied from elsewhere.\n * SPDX-License-Identifier: ${marker}\n */\nexport const x = 1;\n`,
      );
    expect(() => collect("LGPL-3.0-or-later")).toThrow(
      /dist\/bundle\.js embeds code marked LGPL-3\.0-or-later, and no closure component declares LGPL-3\.0-or-later/,
    );
    expect(() => collect("MIT")).toThrow(/no closure component declares MIT/);
    expect(collect("GPL-2.0-only").effectiveSpdx).toBe("GPL-2.0-only");
    expect(embeddedLicenseMarkers(root)).toEqual([
      { path: "dist/bundle.js", expression: "GPL-2.0-only" },
    ]);
    // Only comments the parser finds count, and the policy decides the licences they name.
    expect(() => collectScript("obj.while()/2/*!SPDX-License-Identifier:Apache-2.0*/;\n")).toThrow(
      /dist\/bundle\.js embeds code marked Apache-2\.0, and no closure component declares Apache-2\.0/,
    );
    expect(() => collectScript("/*! @license Beerware */\nexport const x = 1;\n")).toThrow(
      /dist\/bundle\.js embeds code marked Beerware: no permitted SPDX branch/,
    );
    expect(() => collectScript("export const = ;\n")).toThrow(/dist\/bundle\.js does not parse/);
    for (const text of [
      "if(x){}/[/*] SPDX-License-Identifier:Apache-2.0*/.test(x);\n",
      "/*! @license React-17.0.2 */\nexport const x = 1;\n",
    ])
      expect(collectScript(text).effectiveSpdx).toBe("GPL-2.0-only");
  });

  test("a pinned script template parses with its placeholders filled, and other unparseable scripts are refused", () => {
    const root = resolve(scratch, "script-template");
    const source = resolve(scratch, "script-template-source");
    mkdirSync(resolve(root, "assets"), { recursive: true });
    mkdirSync(source, { recursive: true });
    cpSync(resolve(repository, "packages/git/LICENSE"), resolve(root, "LICENSE"));
    const path = "assets/flamegraph.js";
    const placeholder = "{{FLAMEGRAPH_DATA}}";
    const data = `const EMBEDDED_DATA = ${placeholder};\n`;
    const template = `// SPDX-License-Identifier: GPL-2.0-only\n${data}`;
    const pinned = sha256(template);
    const fill = [{ placeholder, replacement: "null" }];
    const ship = (text: string) => writeFileSync(resolve(root, path), text);
    const pin = (templates: unknown) =>
      writeFileSync(
        resolve(source, "package-artifacts.json"),
        JSON.stringify(
          templates === undefined ? { files: [] } : { files: [], scriptTemplates: templates },
        ),
      );
    const shipPinned = (text: string) => {
      ship(text);
      pin([{ path, sha256: sha256(text), substitutions: fill }]);
    };
    const markers = () => embeddedLicenseMarkers(root, readScriptTemplates(source, "t"));
    const collect = () =>
      collectPackageSpdxClosure({
        repoRoot: root,
        packageName: "@waffle-os/script-template",
        packageDirectory: "script-template",
        sourceRoot: source,
        packedRoot: root,
        manifest: { name: "@waffle-os/script-template", version: "0.0.0", license: "GPL-2.0-only" },
        artifacts: [],
        inBaseClosure: false,
        allowCopyleftFamilies: new Set(["script-template"]),
      });

    // Unpinned, the template is a script that does not parse.
    ship(template);
    pin(undefined);
    expect(() => collect()).toThrow(
      /assets\/flamegraph\.js does not parse, so its licence comments cannot be read/,
    );

    // Pinned at its exact bytes, it parses with the placeholder filled, and the closure must
    // declare its markers.
    shipPinned(template);
    expect(collect().effectiveSpdx).toBe("GPL-2.0-only");
    expect(markers()).toEqual([{ path, expression: "GPL-2.0-only" }]);
    shipPinned(`// SPDX-License-Identifier: MIT\n${data}`);
    expect(() => collect()).toThrow(
      /assets\/flamegraph\.js embeds code marked MIT, and no closure component declares MIT/,
    );

    // The template goes through the same parse as any script, so its markers are the parser's:
    // a marker-like token in a string, comment or regular expression, or a line comment ended by
    // U+2028 or U+2029, changes nothing.
    for (const code of [
      "/* @license GPL-3.0-only */",
      "/** @license GPL-3.0-only */ export const x = 1;",
      "/* SPDX-License-Identifier: GPL-3.0-only */",
      'const s = "@license"; // @license GPL-3.0-only',
      "/* @license */ // @license GPL-3.0-only",
      "const r = /@license/; // @license GPL-3.0-only",
      'const s = "*/ @license MIT"; /* @license GPL-3.0-only */',
      "// @license GPL-3.0-only export const x = 1;",
      "// @license GPL-3.0-only export const x = 1;",
    ]) {
      expect(licenseMarkers("parsed.js", code)).toEqual(["GPL-3.0-only"]);
      shipPinned(`${code}\n${data}`);
      expect(markers()).toEqual([{ path, expression: "GPL-3.0-only" }]);
      expect(() => collect()).toThrow(
        /assets\/flamegraph\.js embeds code marked GPL-3\.0-only, and no closure component declares GPL-3\.0-only/,
      );
    }

    // A placeholder the file lacks, one inside a comment, and a filled template that still does
    // not parse are refused.
    shipPinned("// SPDX-License-Identifier: GPL-2.0-only\nconst EMBEDDED_DATA = null;\n");
    expect(() => collect()).toThrow(
      /assets\/flamegraph\.js has no template placeholder \{\{FLAMEGRAPH_DATA\}\}/,
    );
    shipPinned(`// @license ${placeholder}\n${data}`);
    expect(() => collect()).toThrow(
      /assets\/flamegraph\.js has a template placeholder inside a comment/,
    );
    shipPinned(`${data}const = ;\n`);
    expect(() => collect()).toThrow(/assets\/flamegraph\.js does not parse/);

    // Pinned at other bytes, it is refused.
    ship(template);
    const changed = sha256(`${template}\n`);
    pin([{ path, sha256: changed, substitutions: fill }]);
    expect(() => collect()).toThrow(
      new RegExp(
        `assets/flamegraph\\.js is pinned as a script template at sha256 ${changed}, ` +
          `but its bytes have sha256 ${pinned}`,
      ),
    );

    // A pin only covers its own path: another unparseable script is still refused.
    pin([{ path, sha256: pinned, substitutions: fill }]);
    writeFileSync(resolve(root, "assets/other.js"), "export const = ;\n");
    expect(() => collect()).toThrow(/assets\/other\.js does not parse/);
    rmSync(resolve(root, "assets/other.js"));

    // A pin for a file the package does not ship, and malformed entries, are refused.
    pin([{ path: "assets/missing.js", sha256: pinned, substitutions: fill }]);
    expect(() => collect()).toThrow(
      /Pinned script templates not in the package: assets\/missing\.js/,
    );
    for (const entry of [
      { path: "../flamegraph.js", sha256: pinned, substitutions: fill },
      { path: "assets/flamegraph.html", sha256: pinned, substitutions: fill },
      { path: "node_modules/x/flamegraph.js", sha256: pinned, substitutions: fill },
      { path, sha256: "ABC", substitutions: fill },
      { path, sha256: pinned },
      { path, sha256: pinned, substitutions: [] },
      { path, sha256: pinned, substitutions: fill, note: "extra" },
      { path, sha256: pinned, substitutions: [{ placeholder, replacement: "{}" }] },
      { path, sha256: pinned, substitutions: [{ placeholder: "{{A*/B}}", replacement: "null" }] },
      { path, sha256: pinned, substitutions: [{ placeholder: "{{A\nB}}", replacement: "null" }] },
      { path, sha256: pinned, substitutions: [{ placeholder: "DATA", replacement: "null" }] },
      { path, sha256: pinned, substitutions: [{ placeholder, replacement: "null", x: 1 }] },
    ]) {
      pin([entry]);
      expect(() => collect()).toThrow(/invalid scriptTemplates entry/);
    }
    pin([{ path, sha256: pinned, substitutions: fill.concat(fill) }]);
    expect(() => collect()).toThrow(
      /duplicate placeholder in script template assets\/flamegraph\.js/,
    );
    pin([
      { path, sha256: pinned, substitutions: fill },
      { path, sha256: pinned, substitutions: fill },
    ]);
    expect(() => collect()).toThrow(/duplicate script template assets\/flamegraph\.js/);
  });

  test("Python pins the CPython flamegraph template at its upstream bytes", () => {
    const python = resolve(repository, "packages/python");
    const templates = readScriptTemplates(python, "@waffle-os/python");
    expect(Array.from(templates)).toEqual([
      [
        "assets/python-files/Lib/profiling/sampling/_flamegraph_assets/flamegraph.js",
        {
          sha256: "9b39e61bfeadb6e4f9132c6dedb3b6f62f421821dc98261079ca6942f7649995",
          placeholders: ["{{FLAMEGRAPH_DATA}}"],
        },
      ],
    ]);
  });

  test("real jq package resolves upstream license by exact SHA-256, permits ICU, and includes bundled oniguruma", () => {
    const jqDir = resolve(repository, "packages/jq");
    const packed = resolve(scratch, "jq-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(jqDir, "LICENSE"), resolve(packed, "LICENSE"));
    cpSync(resolve(jqDir, "LICENSE.jq"), resolve(packed, "LICENSE.jq"));
    cpSync(resolve(jqDir, "licenses"), resolve(packed, "licenses"), { recursive: true });
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/jq.wasm"), wasmBytes);
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), wasiLibcNotices());
    const artifacts = [{ path: "dist/jq.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) }];
    const manifest = JSON.parse(readFileSync(resolve(jqDir, "package.json"), "utf8"));
    const closure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/jq",
      packageDirectory: "jq",
      sourceRoot: jqDir,
      packedRoot: packed,
      manifest,
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    });
    expect(closure.category).toBe("permissive");
    expect(closure.selectedBranches).toContain("ICU");
    expect(closure.selectedBranches).toContain("MIT");
    expect(closure.selectedBranches).toContain("BSD-2-Clause");
    expect(closure.selectedBranches).toContain("BSD-3-Clause");
    const jqComponent = closure.components.find((c) => c.role === "upstream" && c.name === "jq");
    expect(jqComponent?.licenseTexts).toEqual([
      {
        path: "LICENSE.jq",
        sha256: "ad2b4a266b2268939c1446979759706077421cf906a203aa188c6f396e8cfd74",
      },
    ]);
    const onigComponent = closure.components.find(
      (c) => c.role === "upstream" && c.name === "oniguruma",
    );
    expect(onigComponent?.licenseTexts).toEqual([
      {
        path: "licenses/oniguruma-COPYING.txt",
        sha256: "70ba5469ea0bab6e18a32d7009068f996503168d27be57747e08da34337ff26f",
      },
    ]);
    verifyPackedSpdxClosure(packed, "@waffle-os/jq", closure, artifacts, false, new Set(), "jq");

    // Removing LICENSE.jq breaks the exact licenseSha256 match and must fail closed.
    rmSync(resolve(packed, "LICENSE.jq"));
    expect(() =>
      collectPackageSpdxClosure({
        repoRoot: repository,
        packageName: "@waffle-os/jq",
        packageDirectory: "jq",
        sourceRoot: jqDir,
        packedRoot: packed,
        manifest,
        artifacts,
        inBaseClosure: false,
        allowCopyleftFamilies: new Set(),
      }),
    ).toThrow(/Missing required license text: COPYING/);
  });

  test("real tar package resolves multi-upstream libarchive + zlib SPDX closure", () => {
    const tarDir = resolve(repository, "packages/tar");
    const packed = resolve(scratch, "tar-packed");
    mkdirSync(resolve(packed, "dist"), { recursive: true });
    cpSync(resolve(tarDir, "LICENSE"), resolve(packed, "LICENSE"));
    cpSync(resolve(tarDir, "licenses"), resolve(packed, "licenses"), { recursive: true });
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "dist/tar.wasm"), wasmBytes);
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), wasiLibcNotices());
    const artifacts = [{ path: "dist/tar.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) }];
    const manifest = JSON.parse(readFileSync(resolve(tarDir, "package.json"), "utf8"));
    const closure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/tar",
      packageDirectory: "tar",
      sourceRoot: tarDir,
      packedRoot: packed,
      manifest,
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    });
    expect(closure.category).toBe("permissive");
    expect(closure.selectedBranches).toEqual([
      "BSD-2-Clause",
      "BSD-3-Clause",
      "CC0-1.0",
      "MIT",
      "Zlib",
    ]);
    const libarchive = closure.components.find(
      (c) => c.role === "upstream" && c.name === "libarchive (bsdtar)",
    );
    const zlib = closure.components.find((c) => c.role === "upstream" && c.name === "zlib");
    expect(libarchive?.version).toBe("3.8.11");
    expect(zlib?.version).toBe("1.4");
    verifyPackedSpdxClosure(packed, "@waffle-os/tar", closure, artifacts, false, new Set(), "tar");
  });

  test("wasi-libc closure cites packed notice files, handles uppercase .WASM, and fails when any pinned text is missing", () => {
    const root = resolve(scratch, "wasi-libc-closure");
    mkdirSync(resolve(root, "dist"), { recursive: true });
    cpSync(resolve(repository, "packages/coreutils/LICENSE"), resolve(root, "LICENSE"));
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    const upperPath = "dist/TOOL.WASM";
    writeFileSync(resolve(root, upperPath), wasmBytes);
    const manifest = { name: "@waffle-os/wasi-fixture", version: "0.0.0", license: "MIT" };
    const collect = (artifactPath: string) =>
      collectPackageSpdxClosure({
        repoRoot: repository,
        packageName: "@waffle-os/wasi-fixture",
        packageDirectory: "wasi-fixture",
        sourceRoot: root,
        packedRoot: root,
        manifest,
        artifacts: [{ path: artifactPath, bytes: wasmBytes.length, sha256: sha256(wasmBytes) }],
        inBaseClosure: true,
        allowCopyleftFamilies: new Set(),
      });

    expect(() => collect(upperPath)).toThrow(/lacks the wasi-libc notice for:/);

    writeFileSync(resolve(root, "dist/tool.wasm"), wasmBytes);
    const noticePath = resolve(root, "dist/THIRD_PARTY_NOTICES.txt");
    writeFileSync(noticePath, wasiLibcNotices().replace("musl as a whole is licensed", ""));
    expect(() => collect("dist/tool.wasm")).toThrow(
      /wasi-libc notice for: libc-top-half\/musl\/COPYRIGHT\n/,
    );

    writeFileSync(noticePath, wasiLibcNotices());
    const noticeSha = sha256(readFileSync(noticePath));
    const closure = collect(upperPath);
    const wasiLibc = closure.components.find((component) => component.role === "wasi-libc");
    const pin = readWasiLibcPin(resolve(repository, "packages/waffle"));
    expect(wasiLibc?.version).toBe(`${pin.tag}+${pin.commit.slice(0, 12)}`);
    expect(wasiLibc?.source).toBe("https://github.com/ShaulLavo/wasi-libc");
    expect(wasiLibc?.licenseTexts).toEqual([
      { path: "dist/THIRD_PARTY_NOTICES.txt", sha256: noticeSha },
    ]);
    expect(wasiLibc?.licenseTexts.some((item) => item.path.startsWith("packages/"))).toBe(false);
    verifyPackedSpdxClosure(
      root,
      "@waffle-os/wasi-fixture",
      closure,
      [{ path: upperPath, bytes: wasmBytes.length, sha256: sha256(wasmBytes) }],
      true,
      new Set(),
      "wasi-fixture",
    );

    // Separate packed notice files under licenses/ are all cited, never an external repo file.
    const splitRoot = resolve(scratch, "wasi-libc-split");
    mkdirSync(resolve(splitRoot, "dist"), { recursive: true });
    mkdirSync(resolve(splitRoot, "licenses"), { recursive: true });
    cpSync(resolve(repository, "packages/jq/LICENSE"), resolve(splitRoot, "LICENSE"));
    const canonicalLibcDir = resolve(repository, "tools/licenses/wasi-libc");
    for (const file of readdirSync(canonicalLibcDir)) {
      if (!file.endsWith(".txt")) continue;
      cpSync(resolve(canonicalLibcDir, file), resolve(splitRoot, "licenses", `wasi-libc-${file}`));
    }
    writeFileSync(resolve(splitRoot, "dist/TOOL.WASM"), wasmBytes);
    const splitClosure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/wasi-split",
      packageDirectory: "wasi-split",
      sourceRoot: splitRoot,
      packedRoot: splitRoot,
      manifest: { name: "@waffle-os/wasi-split", version: "0.0.0", license: "MIT" },
      artifacts: [{ path: upperPath, bytes: wasmBytes.length, sha256: sha256(wasmBytes) }],
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });
    const splitWasi = splitClosure.components.find((component) => component.role === "wasi-libc");
    expect(splitWasi?.licenseTexts.length).toBe(8);
    expect(
      splitWasi?.licenseTexts.every((item) => item.path.startsWith("licenses/wasi-libc-")),
    ).toBe(true);
    verifyPackedSpdxClosure(
      splitRoot,
      "@waffle-os/wasi-split",
      splitClosure,
      [{ path: upperPath, bytes: wasmBytes.length, sha256: sha256(wasmBytes) }],
      true,
      new Set(),
      "wasi-split",
    );
  });

  test("verifyPackedSpdxClosure rejects component license texts that are missing, escape packedRoot, are symlinks, or differ", () => {
    const root = resolve(scratch, "component-packed-check");
    mkdirSync(resolve(root, "dist"), { recursive: true });
    cpSync(resolve(repository, "packages/coreutils/LICENSE"), resolve(root, "LICENSE"));
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(root, "dist/tool.wasm"), wasmBytes);
    const noticePath = resolve(root, "dist/THIRD_PARTY_NOTICES.txt");
    writeFileSync(noticePath, wasiLibcNotices());
    const noticeSha = sha256(readFileSync(noticePath));
    const artifacts = [{ path: "dist/tool.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) }];
    const closure = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/packed-check",
      packageDirectory: "packed-check",
      sourceRoot: root,
      packedRoot: root,
      manifest: { name: "@waffle-os/packed-check", version: "0.0.0", license: "MIT" },
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });

    const outsideFile = resolve(scratch, "outside-notice.txt");
    writeFileSync(outsideFile, "outside\n");
    const outsideDir = resolve(scratch, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(resolve(outsideDir, "escaped.txt"), "escaped\n");
    symlinkSync(noticePath, resolve(root, "dist/notice-link.txt"));
    symlinkSync(outsideDir, resolve(root, "escaped-dir"));
    symlinkSync(resolve(root, "dist"), resolve(root, "dist-link"));
    const licenseSha = sha256(readFileSync(resolve(root, "LICENSE")));

    const verifyWithWasiRefs = (licenseTexts: { path: string; sha256: string }[]) =>
      verifyPackedSpdxClosure(
        root,
        "@waffle-os/packed-check",
        {
          ...closure,
          components: closure.components.map((component) =>
            component.role === "wasi-libc" ? { ...component, licenseTexts } : component,
          ),
        },
        artifacts,
        true,
        new Set(),
        "packed-check",
      );

    expect(() =>
      verifyWithWasiRefs([{ path: "dist/missing.txt", sha256: noticeSha }]),
    ).toThrow(/wasi-libc license text is not in the package: dist\/missing\.txt/);
    expect(() =>
      verifyWithWasiRefs([{ path: "../outside-notice.txt", sha256: sha256("outside\n") }]),
    ).toThrow(/wasi-libc license text is not in the package: \.\.\/outside-notice\.txt/);
    expect(() =>
      verifyWithWasiRefs([{ path: outsideFile, sha256: sha256("outside\n") }]),
    ).toThrow(/wasi-libc license text is not in the package:/);
    expect(() =>
      verifyWithWasiRefs([{ path: noticePath, sha256: noticeSha }]),
    ).toThrow(/wasi-libc license text is not in the package:/);
    expect(() =>
      verifyWithWasiRefs([{ path: "dist/../LICENSE", sha256: licenseSha }]),
    ).toThrow(/wasi-libc license text is not in the package: dist\/\.\.\/LICENSE/);
    expect(() =>
      verifyWithWasiRefs([{ path: "./LICENSE", sha256: licenseSha }]),
    ).toThrow(/wasi-libc license text is not in the package: \.\/LICENSE/);
    expect(() =>
      verifyWithWasiRefs([
        {
          path: "packages/waffle/LICENSES/Apache-2.0.txt",
          sha256: sha256(readFileSync(resolve(repository, "packages/waffle/LICENSES/Apache-2.0.txt"))),
        },
      ]),
    ).toThrow(/wasi-libc license text is not in the package: packages\/waffle\/LICENSES\/Apache-2\.0\.txt/);
    expect(() =>
      verifyWithWasiRefs([{ path: "dist/notice-link.txt", sha256: noticeSha }]),
    ).toThrow(/wasi-libc license text is not in the package: dist\/notice-link\.txt/);
    expect(() =>
      verifyWithWasiRefs([{ path: "dist-link/THIRD_PARTY_NOTICES.txt", sha256: noticeSha }]),
    ).toThrow(/wasi-libc license text is not in the package: dist-link\/THIRD_PARTY_NOTICES\.txt/);
    expect(() =>
      verifyWithWasiRefs([{ path: "escaped-dir/escaped.txt", sha256: sha256("escaped\n") }]),
    ).toThrow(/wasi-libc license text is not in the package: escaped-dir\/escaped\.txt/);
    expect(() =>
      verifyWithWasiRefs([{ path: "dist/THIRD_PARTY_NOTICES.txt", sha256: "0".repeat(64) }]),
    ).toThrow(/wasi-libc license text hash differs: dist\/THIRD_PARTY_NOTICES\.txt/);
    expect(() => verifyWithWasiRefs([])).toThrow(/wasi-libc has no license texts/);
    // Pointing wasi-libc at the package's ordinary LICENSE must fail even with a matching hash,
    // both while the pinned notice is present and after the pinned notice is removed.
    expect(() =>
      verifyWithWasiRefs([{ path: "LICENSE", sha256: licenseSha }]),
    ).toThrow(/wasi-libc license texts do not match packed wasi-libc notices/);

    const withoutNoticeRoot = resolve(scratch, "packed-check-no-notice");
    cpSync(root, withoutNoticeRoot, { recursive: true, verbatimSymlinks: true });
    rmSync(resolve(withoutNoticeRoot, "dist/THIRD_PARTY_NOTICES.txt"));
    const licenseOnlyArtifacts = artifacts.filter(
      (artifact) => artifact.path !== "dist/THIRD_PARTY_NOTICES.txt",
    );
    const licenseOnlyClosure = {
      ...closure,
      licenseTexts: closure.licenseTexts.filter(
        (text) => text.path !== "dist/THIRD_PARTY_NOTICES.txt",
      ),
      artifacts: closure.artifacts.filter(
        (artifact) => artifact.path !== "dist/THIRD_PARTY_NOTICES.txt",
      ),
      components: closure.components.map((component) =>
        component.role === "wasi-libc"
          ? { ...component, licenseTexts: [{ path: "LICENSE", sha256: licenseSha }] }
          : component,
      ),
    };
    expect(() =>
      verifyPackedSpdxClosure(
        withoutNoticeRoot,
        "@waffle-os/packed-check",
        licenseOnlyClosure,
        licenseOnlyArtifacts,
        true,
        new Set(),
        "packed-check",
      ),
    ).toThrow(/lacks the wasi-libc notice for:/);

    // Duplicate components cannot hide an earlier bad license reference.
    const wasiComponent = closure.components.find((component) => component.role === "wasi-libc")!;
    expect(() =>
      verifyPackedSpdxClosure(
        root,
        "@waffle-os/packed-check",
        {
          ...closure,
          components: closure.components.concat([wasiComponent]),
        },
        artifacts,
        true,
        new Set(),
        "packed-check",
      ),
    ).toThrow(/duplicate SPDX component wasi-libc:wasi-libc@/);
  });

  test("unlisted packed .WASM files still trigger wasi-libc closure collection and verification", () => {
    const root = resolve(scratch, "unlisted-packed-wasm");
    mkdirSync(resolve(root, "dist"), { recursive: true });
    cpSync(resolve(repository, "packages/coreutils/LICENSE"), resolve(root, "LICENSE"));
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(root, "dist/EXTRA.WASM"), wasmBytes);
    const manifest = { name: "@waffle-os/unlisted-wasm", version: "0.0.0", license: "MIT" };
    const collect = () =>
      collectPackageSpdxClosure({
        repoRoot: repository,
        packageName: "@waffle-os/unlisted-wasm",
        packageDirectory: "unlisted-wasm",
        sourceRoot: root,
        packedRoot: root,
        manifest,
        artifacts: [],
        inBaseClosure: true,
        allowCopyleftFamilies: new Set(),
      });

    expect(() => collect()).toThrow(/lacks the wasi-libc notice for:/);

    const noticePath = resolve(root, "dist/NOTICE");
    writeFileSync(noticePath, wasiLibcNotices());
    const closure = collect();
    const wasiLibc = closure.components.find((component) => component.role === "wasi-libc");
    expect(wasiLibc?.licenseTexts).toEqual([
      { path: "dist/NOTICE", sha256: sha256(readFileSync(noticePath)) },
    ]);
    verifyPackedSpdxClosure(
      root,
      "@waffle-os/unlisted-wasm",
      closure,
      [],
      true,
      new Set(),
      "unlisted-wasm",
    );

    const withoutWasi = {
      ...closure,
      components: closure.components.filter((component) => component.role !== "wasi-libc"),
    };
    expect(() =>
      verifyPackedSpdxClosure(
        root,
        "@waffle-os/unlisted-wasm",
        withoutWasi,
        [],
        true,
        new Set(),
        "unlisted-wasm",
      ),
    ).toThrow(/missing wasi-libc component for packed Wasm module/);
  });

  test("unlisted .WASM files under node_modules in a packed tarball require wasi-libc closure", () => {
    const root = resolve(scratch, "bundled-node-modules-wasm");
    mkdirSync(resolve(root, "node_modules/bundled-dep"), { recursive: true });
    cpSync(resolve(repository, "packages/coreutils/LICENSE"), resolve(root, "LICENSE"));
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(root, "node_modules/bundled-dep/EXTRA.WASM"), wasmBytes);
    const manifest = { name: "@waffle-os/bundled-wasm", version: "0.0.0", license: "MIT" };
    const collect = () =>
      collectPackageSpdxClosure({
        repoRoot: repository,
        packageName: "@waffle-os/bundled-wasm",
        packageDirectory: "bundled-wasm",
        sourceRoot: root,
        packedRoot: root,
        manifest,
        artifacts: [],
        inBaseClosure: true,
        allowCopyleftFamilies: new Set(),
      });

    expect(() => collect()).toThrow(/lacks the wasi-libc notice for:/);

    const noticePath = resolve(root, "THIRD-PARTY-NOTICES.md");
    writeFileSync(noticePath, wasiLibcNotices());
    const closure = collect();
    const wasiLibc = closure.components.find((component) => component.role === "wasi-libc");
    expect(wasiLibc?.licenseTexts).toEqual([
      { path: "THIRD-PARTY-NOTICES.md", sha256: sha256(readFileSync(noticePath)) },
    ]);
    verifyPackedSpdxClosure(
      root,
      "@waffle-os/bundled-wasm",
      closure,
      [],
      true,
      new Set(),
      "bundled-wasm",
    );

    const withoutWasi = {
      ...closure,
      components: closure.components.filter((component) => component.role !== "wasi-libc"),
    };
    expect(() =>
      verifyPackedSpdxClosure(
        root,
        "@waffle-os/bundled-wasm",
        withoutWasi,
        [],
        true,
        new Set(),
        "bundled-wasm",
      ),
    ).toThrow(/missing wasi-libc component for packed Wasm module/);
  });

  test("wasi-libc SPDX closure reads sourceCommit pin, derives repository URL, and fails closed when missing", () => {
    const missingRepo = resolve(scratch, "missing-wasi-pin-repo");
    const packed = resolve(scratch, "wasi-pin-packed");
    mkdirSync(missingRepo, { recursive: true });
    mkdirSync(packed, { recursive: true });
    cpSync(resolve(repository, "packages/coreutils/LICENSE"), resolve(packed, "LICENSE"));
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    writeFileSync(resolve(packed, "guest.wasm"), wasmBytes);
    writeFileSync(resolve(packed, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices());
    const manifest = { name: "@waffle-os/pin-check", version: "0.0.0", license: "MIT" };
    const artifacts = [{ path: "guest.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) }];

    expect(() =>
      collectPackageSpdxClosure({
        repoRoot: missingRepo,
        packageName: "@waffle-os/pin-check",
        packageDirectory: "pin-check",
        sourceRoot: packed,
        packedRoot: packed,
        manifest,
        artifacts,
        inBaseClosure: true,
        allowCopyleftFamilies: new Set(),
      }),
    ).toThrow(/Missing wasi-libc pin manifest/);

    const gitRepo = resolve(scratch, "committed-wasi-pin-repo");
    mkdirSync(resolve(gitRepo, "packages/waffle/scripts"), { recursive: true });
    const basePin = JSON.parse(
      readFileSync(resolve(repository, "packages/waffle/scripts/wasi-libc.json"), "utf8"),
    ) as Record<string, string>;
    const committedPin = {
      ...basePin,
      repository: "ExampleOrg/custom-wasi-libc",
      tag: "waffle-v9.9.9",
      commit: "1".repeat(40),
    };
    const pinFile = resolve(gitRepo, "packages/waffle/scripts/wasi-libc.json");
    writeFileSync(pinFile, `${JSON.stringify(committedPin, null, 2)}\n`);
    execFileSync("git", ["init", "-q"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo });
    execFileSync("git", ["add", "packages/waffle/scripts/wasi-libc.json"], { cwd: gitRepo });
    execFileSync("git", ["commit", "-q", "-m", "pin"], { cwd: gitRepo });
    const committedSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: gitRepo,
      encoding: "utf8",
    }).trim();

    // Dirty the working tree with a different pin; sourceCommit must win.
    writeFileSync(
      pinFile,
      `${JSON.stringify({ ...committedPin, repository: "DirtyOrg/wrong", tag: "waffle-v0.0.0" }, null, 2)}\n`,
    );

    const closure = collectPackageSpdxClosure({
      repoRoot: gitRepo,
      sourceCommit: committedSha,
      packageName: "@waffle-os/pin-check",
      packageDirectory: "pin-check",
      sourceRoot: packed,
      packedRoot: packed,
      manifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    });
    const wasiLibc = closure.components.find((component) => component.role === "wasi-libc");
    expect(wasiLibc?.version).toBe(`waffle-v9.9.9+${"1".repeat(12)}`);
    expect(wasiLibc?.source).toBe("https://github.com/ExampleOrg/custom-wasi-libc");
  });
});
