import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { diffutilsCases, type DiffutilsCase } from "../tests/cases.ts";
import { writeFixtures } from "../tests/fixtures.ts";
import {
  executeNative,
  executeWasm,
  nativeVersion,
  type Executables,
} from "../tests/oracle.ts";

const root = resolve(import.meta.dirname, "..");
assert.ok(existsSync(resolve(root, "dist/diff.wasm")), "Build dist/diff.wasm first");
assert.ok(existsSync(resolve(root, "dist/cmp.wasm")), "Build dist/cmp.wasm first");
const executables: Executables = {
  diff: process.env.GNU_DIFF ?? "diff",
  cmp: process.env.GNU_CMP ?? "cmp",
};
nativeVersion(executables.diff, "diff");
nativeVersion(executables.cmp, "cmp");
mkdirSync(resolve(root, ".build"), { recursive: true });
const scratch = mkdtempSync(resolve(root, ".build/oracle-"));

function seedNestedWorkdir(base: string, relativeDir: string): string {
  const workDir = resolve(base, relativeDir);
  mkdirSync(resolve(workDir, "dir-a"), { recursive: true });
  mkdirSync(resolve(workDir, "dir-b"), { recursive: true });
  writeFileSync(resolve(workDir, "a.txt"), "nested-alpha\nnested-beta\n");
  writeFileSync(resolve(workDir, "b.txt"), "nested-alpha\nnested-gamma\n");
  writeFileSync(resolve(workDir, "dir-a/item.txt"), "dir-a-body\n");
  writeFileSync(resolve(workDir, "dir-b/item.txt"), "dir-b-body\n");
  return workDir;
}

const nonRootFixtures: readonly DiffutilsCase[] = [
  { name: "non-root diff unified", program: "diff", args: ["-u", "a.txt", "b.txt"], exit: 1 },
  { name: "non-root diff recursive", program: "diff", args: ["-r", "dir-a", "dir-b"], exit: 1 },
  { name: "non-root cmp different", program: "cmp", args: ["a.txt", "b.txt"], exit: 1 },
  { name: "non-root cmp identical", program: "cmp", args: ["a.txt", "a.txt"], exit: 0 },
];

const cwdEnvs: readonly { readonly label: string; readonly env: Readonly<Record<string, string>> }[] =
  [
    { label: "PWD absent", env: {} },
    { label: "forged PWD=/", env: { PWD: "/" } },
    { label: "forged PWD=/absent", env: { PWD: "/absent" } },
  ];

function verifyNestedDirectory(
  scratchRoot: string,
  relativeDir: string,
  nativeBins: Executables,
): void {
  const workDir = seedNestedWorkdir(scratchRoot, relativeDir);
  const guestCwd = `/${relativeDir}`;
  for (const fixture of nonRootFixtures) {
    const expected = executeNative(workDir, nativeBins, fixture);
    assert.equal(expected.exit, fixture.exit, `${guestCwd} ${fixture.name}: native exit`);
    verifyNestedVariants(scratchRoot, guestCwd, fixture, expected);
  }
}

function verifyNestedVariants(
  scratchRoot: string,
  guestCwd: string,
  fixture: DiffutilsCase,
  expected: ReturnType<typeof executeNative>,
): void {
  for (const variant of cwdEnvs) {
    const actual = executeWasm(scratchRoot, fixture, { cwd: guestCwd, env: variant.env });
    assert.deepEqual(actual, expected, `${guestCwd} (${variant.label}) ${fixture.name}`);
  }
}

try {
  writeFixtures(scratch);
  for (const fixture of diffutilsCases) {
    const expected = executeNative(scratch, executables, fixture);
    assert.equal(expected.exit, fixture.exit, `${fixture.name}: native oracle exit`);
    const actual = executeWasm(scratch, fixture);
    assert.deepEqual(actual, expected, fixture.name);
  }
  // Decoy files at / with identical names prove non-root relative lookup uses runtime_proc.cwd.
  writeFileSync(resolve(scratch, "a.txt"), "wrong-root-a\n");
  writeFileSync(resolve(scratch, "b.txt"), "wrong-root-a\n");
  for (const relativeDir of ["nested/sub", "nested/café"]) {
    verifyNestedDirectory(scratch, relativeDir, executables);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(
  `GNU diffutils 3.12 and Wasm: ${diffutilsCases.length} root cases and ${nonRootFixtures.length * 2 * cwdEnvs.length} non-root cwd cases passed`,
);
