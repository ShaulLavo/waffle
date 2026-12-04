import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  linkSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { privatePackage, replacePatchedFile } from "./patch-git-source.ts";

test("patch replacement preserves the shared cache's hard-linked bytes", () => {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "cache-isolation-"));
  try {
    const cache = resolve(root, "cache.js"),
      installed = resolve(root, "installed.js");
    writeFileSync(cache, "original");
    linkSync(cache, installed);
    replacePatchedFile(installed, "patched");
    assert.equal(readFileSync(cache, "utf8"), "original");
    assert.equal(readFileSync(installed, "utf8"), "patched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a package linked into Bun's global store is copied into the install before patching", () => {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "store-isolation-"));
  try {
    // The store, as `install.globalStore` lays it out: each entry holds its package and
    // relative links to the entries of its dependencies.
    const store = resolve(root, "store");
    mkdirSync(resolve(store, "dep@1-b/node_modules/dep"), { recursive: true });
    writeFileSync(resolve(store, "dep@1-b/node_modules/dep/index.js"), "dependency");
    mkdirSync(resolve(store, "pkg@1-a/node_modules/pkg"), { recursive: true });
    writeFileSync(resolve(store, "pkg@1-a/node_modules/pkg/index.js"), "original");
    symlinkSync("../../dep@1-b/node_modules/dep", resolve(store, "pkg@1-a/node_modules/dep"));
    // An install whose virtual store links to it, and a workspace package that depends on it.
    const install = resolve(root, "checkout");
    mkdirSync(resolve(install, "node_modules/.bun"), { recursive: true });
    symlinkSync(resolve(store, "pkg@1-a"), resolve(install, "node_modules/.bun/pkg@1"));
    mkdirSync(resolve(install, "packages/git/node_modules"), { recursive: true });
    symlinkSync(
      "../../../node_modules/.bun/pkg@1/node_modules/pkg",
      resolve(install, "packages/git/node_modules/pkg"),
    );

    const directory = privatePackage(install, resolve(install, "packages/git/node_modules/pkg"));
    replacePatchedFile(resolve(directory, "index.js"), "patched");

    assert.equal(readFileSync(resolve(store, "pkg@1-a/node_modules/pkg/index.js"), "utf8"), "original");
    assert.equal(readFileSync(resolve(install, "packages/git/node_modules/pkg/index.js"), "utf8"), "patched");
    assert.ok(!lstatSync(resolve(install, "node_modules/.bun/pkg@1")).isSymbolicLink());
    const dependency = resolve(install, "node_modules/.bun/pkg@1/node_modules/dep/index.js");
    assert.equal(readFileSync(dependency, "utf8"), "dependency");
    // A second run finds nothing left to copy and patches the same private file.
    assert.equal(privatePackage(install, resolve(install, "packages/git/node_modules/pkg")), directory);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
