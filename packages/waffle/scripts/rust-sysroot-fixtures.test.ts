import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { linkArguments, sysrootLinkInputs } from "./build-rust-sysroot-fixtures.ts";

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
