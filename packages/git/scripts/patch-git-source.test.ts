import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  installedPackage,
  patchedFiles,
  patchedPackage,
  patchGitSource,
  pristineSource,
} from "./patch-git-source.ts";

const checkout = resolve(import.meta.dirname, "..");
const upstream = installedPackage(checkout);
const buffer = dirname(createRequire(join(checkout, "package.json")).resolve("buffer/package.json"));
const packageFiles = [
  "package.json",
  "index.js",
  "index.cjs",
  "managers/index.js",
  "managers/index.cjs",
  "models/index.js",
  "models/index.cjs",
];

test("patching this checkout leaves its installed package unchanged", async () => {
  const before = snapshot(upstream);
  patchGitSource(checkout);
  assert.deepEqual(snapshot(upstream), before);
  await assertPatched(checkout);
});

test("a package in Bun's global store is read, not written", async (context) => {
  const { root, store } = fixture(context, "store");
  const before = snapshot(store);
  patchGitSource(root);
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

test("a direct link into the store keeps its dependencies", async (context) => {
  const { root, store } = fixture(context, "direct");
  const before = snapshot(store);
  patchGitSource(root);
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

test("a linked directory inside the package is read, not written", async (context) => {
  const { root, store } = fixture(context, "store", { linkManagers: true });
  const before = snapshot(store);
  patchGitSource(root);
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

test("a second run rewrites nothing", (context) => {
  const { root } = fixture(context, "store");
  patchGitSource(root);
  const files = packageFiles.map((file) => statSync(join(root, patchedFiles, file)));
  patchGitSource(root);
  assert.deepEqual(
    packageFiles.map((file) => statSync(join(root, patchedFiles, file)).ino),
    files.map((file) => file.ino),
  );
});

test("an interrupted run leaves whole files, and the next run completes the copy", async (context) => {
  const { root, store } = fixture(context, "store");
  const before = snapshot(store);
  const output = join(root, patchedFiles);
  // A stray temporary file from a killed run, and a directory where `models/index.js` belongs, so
  // this run fails after it has written the files before that one.
  mkdirSync(join(output, "models"), { recursive: true });
  writeFileSync(join(output, `index.js.1-killed.tmp`), "partial");
  mkdirSync(join(output, "models/index.js/blocked"), { recursive: true });
  assert.throws(() => patchGitSource(root), { code: "EISDIR" });
  assert.deepEqual(snapshot(store), before);
  assert.match(readFileSync(join(output, "index.js"), "utf8"), /strictGitPathDecoder/);
  assert.deepEqual(
    readdirSync(join(output, "models")).filter((name) => name.endsWith(".tmp")),
    [],
  );

  rmSync(join(output, "models/index.js"), { recursive: true });
  patchGitSource(root);
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

test("concurrent builds publish one complete copy", { timeout: 60_000 }, async (context) => {
  const { root, store } = fixture(context, "store");
  const before = snapshot(store);
  const gate = join(root, "go");
  const builds = Array.from({ length: 4 }, (_, index) => build(root, gate, index));
  // Start every build at once, after each has loaded the script.
  while (!Array.from({ length: 4 }, (_, index) => existsSync(`${gate}-${index}`)).every(Boolean))
    await new Promise((done) => setTimeout(done, 10));
  writeFileSync(gate, "");
  for (const result of await Promise.all(builds)) assert.deepEqual(result, { code: 0, stderr: "" });
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

test("changed upstream bytes are refused before any write", (context) => {
  const { root } = fixture(context, "direct");
  const installed = installedPackage(root);
  rmSync(join(installed, "index.js"));
  writeFileSync(join(installed, "index.js"), "changed upstream source");
  assert.throws(() => patchGitSource(root), /unrecognized Git source: index\.js/);
  assert.equal(existsSync(join(root, ".build")), false);
});

/**
 * An install of isomorphic-git whose package lives in a fake Bun global store: `store` links the
 * workspace through `node_modules/.bun` as Bun does, `direct` links `node_modules/isomorphic-git`
 * straight to the store entry. The entry links the real dependencies of this checkout.
 */
function fixture(
  context: TestContext,
  layout: "store" | "direct",
  options: { linkManagers?: boolean } = {},
) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-patch-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const store = join(scratch, "store");
  const entry = join(store, "isomorphic-git@1.44.5-0123456789abcdef");
  const modules = join(entry, "node_modules");
  for (const file of packageFiles) {
    const linked = options.linkManagers && file.startsWith("managers/");
    const target = join(modules, "isomorphic-git", linked ? `real-${file}` : file);
    mkdirSync(dirname(target), { recursive: true });
    // Pristine bytes, even when an earlier in-place build patched this checkout's install.
    writeFileSync(target, pristineSource(file, readFileSync(join(upstream, file), "utf8")));
  }
  if (options.linkManagers)
    symlinkSync("real-managers", join(modules, "isomorphic-git/managers"), "junction");
  for (const name of readdirSync(dirname(upstream)))
    if (name !== "isomorphic-git" && !name.startsWith("."))
      symlinkSync(realpathSync(join(dirname(upstream), name)), join(modules, name), "junction");

  const root = join(scratch, "checkout");
  mkdirSync(join(root, "node_modules/.bun"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  symlinkSync(buffer, join(root, "node_modules/buffer"), "junction");
  if (layout === "direct")
    symlinkSync(join(modules, "isomorphic-git"), join(root, "node_modules/isomorphic-git"), "junction");
  else {
    symlinkSync(entry, join(root, "node_modules/.bun/isomorphic-git@1.44.5"), "junction");
    symlinkSync(
      ".bun/isomorphic-git@1.44.5/node_modules/isomorphic-git",
      join(root, "node_modules/isomorphic-git"),
      "junction",
    );
  }
  return { root, store };
}

/** Every file and link under `directory`, without following links. */
function snapshot(directory: string, prefix = ""): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) entries[prefix + name] = `-> ${readlinkSync(path)}`;
    else if (stats.isDirectory()) Object.assign(entries, snapshot(path, `${prefix}${name}/`));
    else entries[prefix + name] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return entries;
}

/** The copy carries the hunks and loads with its dependencies from the install. */
async function assertPatched(root: string) {
  const copy = join(root, patchedPackage);
  for (const file of ["index.js", "index.cjs", "managers/index.js", "managers/index.cjs"])
    assert.match(readFileSync(join(copy, file), "utf8"), /strictGitPathDecoder/, file);
  const git = await import(pathToFileURL(join(copy, "index.js")).href);
  assert.equal(typeof git.statusMatrix, "function");
  const managers = await import(pathToFileURL(join(copy, "managers/index.js")).href);
  assert.equal(typeof managers.GitIndexManager, "function");
  const required = createRequire(import.meta.url)(join(copy, "index.cjs"));
  assert.equal(typeof required.statusMatrix, "function");
}

/** Run `patchGitSource(root)` in its own process once `gate` exists. */
function build(root: string, gate: string, index: number) {
  const script = pathToFileURL(join(import.meta.dirname, "patch-git-source.ts")).href;
  const code = `import(${JSON.stringify(script)}).then(({ patchGitSource }) => {
    const { existsSync, writeFileSync } = require("node:fs");
    writeFileSync(${JSON.stringify(`${gate}-${index}`)}, "");
    while (!existsSync(${JSON.stringify(gate)}));
    patchGitSource(${JSON.stringify(root)});
  });`;
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  return new Promise<{ code: number | null; stderr: string }>((done, fail) => {
    child.on("error", fail);
    child.on("close", (code) => done({ code, stderr }));
  });
}
