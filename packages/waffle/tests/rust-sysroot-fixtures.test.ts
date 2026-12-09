import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  linkArguments,
  RUST_CWD_COMMAND_WASM,
  RUST_SYSROOT_FIXTURE_RECEIPT,
  RUST_SYSROOT_RECEIPT_SCHEMA,
  RUST_THREADS_WASM,
  rustSysrootFixtureContract,
  rustSysrootFixtureFiles,
  sealRustSysrootReceipt,
  sysrootLinkInputs,
  verifiedRustSysrootFixtures,
} from "../scripts/build-rust-sysroot-fixtures.ts";
import { digest, SYSROOT_SOURCE } from "../scripts/fixture-sysroot.ts";

const repositoryRoot = resolve(import.meta.dir, "../../..");
const contractInputs = [
  "rust-toolchain.toml",
  "packages/waffle/rust-toolchain.toml",
  "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
  "packages/waffle/scripts/wasi-libc.json",
  "packages/waffle/tests/fixtures/command-cwd-rust.rs",
  "packages/waffle/tests/fixtures/threads.rs",
];
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const SECTION = { type: 1, import: 2 } as const;
const IMPORT_KIND = { function: 0x00, memory: 0x02 } as const;
const FUNC_TYPE = 0x60;
const UTF8 = new TextEncoder();

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeSysroot(): string {
  const root = mkdtempSync(join(tmpdir(), "rust-sysroot-fixtures-"));
  roots.push(root);
  const lib = join(root, "sysroot/lib/wasm32-wasip1");
  mkdirSync(lib, { recursive: true });
  for (const name of ["crt1-command.o", "waffle-command-cwd.o", "libc.a"])
    writeFileSync(join(lib, name), name);
  return join(root, "sysroot");
}

test("link arguments unquote rustc's printed linker command", () => {
  const printed = `"rust-lld" "-flavor" "wasm" "/s p/crt1-command.o" "-L" "a\\"b" "-lc"\n`;
  expect(linkArguments(printed)).toEqual([
    "rust-lld",
    "-flavor",
    "wasm",
    "/s p/crt1-command.o",
    "-L",
    'a"b',
    "-lc",
  ]);
});

test("sysroot link inputs keep sysroot objects and resolve -l archives through sysroot -L paths", () => {
  const sysroot = fakeSysroot();
  const lib = join(sysroot, "lib/wasm32-wasip1");
  const args = [
    "rust-lld",
    "/toolchain/lib/rustlib/wasm32-wasip1/lib/libstd.rlib",
    `${lib}/crt1-command.o`,
    `${lib}/waffle-command-cwd.o`,
    `-L${lib}`,
    "-L/toolchain/lib/rustlib/wasm32-wasip1/lib/self-contained",
    "-l",
    "c",
  ];
  expect(sysrootLinkInputs(args, sysroot)).toEqual([
    `${lib}/crt1-command.o`,
    `${lib}/waffle-command-cwd.o`,
    `${lib}/libc.a`,
  ]);
});

test("an -l archive found only outside the Waffle sysroot fails the link inventory", () => {
  const sysroot = fakeSysroot();
  const args = ["-L/toolchain/lib/rustlib/wasm32-wasip1/lib/self-contained", "-lc"];
  expect(() => sysrootLinkInputs(args, sysroot)).toThrow(
    "-lc does not resolve inside the Waffle sysroot",
  );
});

function uleb(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  do {
    const low = rest & 0x7f;
    rest >>>= 7;
    bytes.push(rest === 0 ? low : low | 0x80);
  } while (rest !== 0);
  return bytes;
}

function encodedName(name: string): number[] {
  const bytes = Array.from(UTF8.encode(name));
  return uleb(bytes.length).concat(bytes);
}

function section(id: number, body: readonly number[]): number[] {
  return [id].concat(uleb(body.length), body);
}

/** A module whose import list is exactly `imports` (`module.name:kind`), with one `() -> ()` type. */
function moduleWithImports(imports: readonly string[]): Uint8Array {
  const entries = imports.flatMap((entry) => {
    const [qualified = "", kind] = entry.split(":");
    const dot = qualified.indexOf(".");
    const names = encodedName(qualified.slice(0, dot)).concat(
      encodedName(qualified.slice(dot + 1)),
    );
    if (kind === "memory") return names.concat([IMPORT_KIND.memory, 0x00, 0x01]);
    return names.concat([IMPORT_KIND.function, 0x00]);
  });
  const types = section(SECTION.type, [0x01, FUNC_TYPE, 0x00, 0x00]);
  const importSection = section(SECTION.import, uleb(imports.length).concat(entries));
  return new Uint8Array(WASM_HEADER.concat(types, importSection));
}

/** A copy of the contract's inputs and a bundle sealed against them, as a warm cache holds it. */
function warmBundle() {
  const scratch = mkdtempSync(join(tmpdir(), "rust-sysroot-bundle-"));
  roots.push(scratch);
  const sourceRoot = join(scratch, "checkout");
  for (const path of contractInputs) {
    mkdirSync(dirname(join(sourceRoot, path)), { recursive: true });
    cpSync(join(repositoryRoot, path), join(sourceRoot, path));
  }
  const bundle = join(scratch, "bundle");
  mkdirSync(bundle);
  const contract = rustSysrootFixtureContract({ sourceRoot });
  const artifacts = contract.artifacts.map((artifact) => {
    const wasm = moduleWithImports(artifact.imports);
    writeFileSync(join(bundle, artifact.path), wasm);
    return { path: artifact.path, size: wasm.length, sha256: digest(wasm) };
  });
  const receipt = sealRustSysrootReceipt({
    schema: RUST_SYSROOT_RECEIPT_SCHEMA,
    contract,
    compiler: { version: "rustc 1.98.1 (test)", files: [] },
    sysroots: {},
    artifacts,
  });
  writeFileSync(
    join(bundle, RUST_SYSROOT_FIXTURE_RECEIPT),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  return { sourceRoot, bundle };
}

test("the cached bundle holds both commands and the receipt", () => {
  expect(rustSysrootFixtureFiles()).toEqual([
    RUST_CWD_COMMAND_WASM,
    RUST_THREADS_WASM,
    RUST_SYSROOT_FIXTURE_RECEIPT,
  ]);
});

test("a warm bundle verifies whole: both artifacts, their digests and exact imports", () => {
  const { sourceRoot, bundle } = warmBundle();
  const verified = verifiedRustSysrootFixtures(bundle, { sourceRoot });
  expect(Array.from(verified.keys())).toEqual([RUST_CWD_COMMAND_WASM, RUST_THREADS_WASM]);
});

test("a threads.rs-only edit invalidates a warm bundle", () => {
  const { sourceRoot, bundle } = warmBundle();
  appendFileSync(join(sourceRoot, "packages/waffle/tests/fixtures/threads.rs"), "\n");
  expect(() => verifiedRustSysrootFixtures(bundle, { sourceRoot })).toThrow(
    "Rust sysroot fixture inputs changed; rebuild explicitly",
  );
});

test("a warm bundle with a changed or missing thread artifact fails verification", () => {
  const { sourceRoot, bundle } = warmBundle();
  appendFileSync(join(bundle, RUST_THREADS_WASM), new Uint8Array([0]));
  expect(() => verifiedRustSysrootFixtures(bundle, { sourceRoot })).toThrow(
    `Rust sysroot fixture ${RUST_THREADS_WASM} changed`,
  );
  rmSync(join(bundle, RUST_THREADS_WASM));
  expect(() => verifiedRustSysrootFixtures(bundle, { sourceRoot })).toThrow(
    `Rust sysroot fixture ${RUST_THREADS_WASM} is missing`,
  );
});

test("a local development sysroot selects its target's fixtures and is recorded as local", () => {
  const sysroot = fakeSysroot();
  const local = { "wasm32-wasip1": sysroot } as const;
  const contract = rustSysrootFixtureContract({ local });
  expect(contract.artifacts.map((artifact) => artifact.path)).toEqual([RUST_CWD_COMMAND_WASM]);
  expect(contract.artifacts[0]?.sysroot).toEqual({
    source: SYSROOT_SOURCE.local,
    target: "wasm32-wasip1",
    path: realpathSync(sysroot),
  });
  expect(rustSysrootFixtureFiles({ local })).toEqual([
    RUST_CWD_COMMAND_WASM,
    RUST_SYSROOT_FIXTURE_RECEIPT,
  ]);
  const { sourceRoot, bundle } = warmBundle();
  expect(() => verifiedRustSysrootFixtures(bundle, { sourceRoot, local })).toThrow(
    "Rust sysroot fixture inputs changed; rebuild explicitly",
  );
});
