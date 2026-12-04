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
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  installedPackage,
  patchedCopies,
  patchedPackage,
  patchGitSource,
  pristineSource,
} from "./patch-git-source.ts";

const checkout = resolve(import.meta.dirname, "..");
const script = pathToFileURL(join(import.meta.dirname, "patch-git-source.ts")).href;
const upstream = installedPackage(checkout);
const buffer = dirname(
  createRequire(join(checkout, "package.json")).resolve("buffer/package.json"),
);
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

test("a nested dependency wins over a hoisted one, as for the installed package", async (context) => {
  // Bun's hoisted layout when the root needs ignore@7: isomorphic-git gets its own ignore@5.
  const { root, store } = fixture(context, "hoisted", { nestedIgnore: true });
  const before = snapshot(store);
  patchGitSource(root);
  assert.deepEqual(snapshot(store), before);
  assert.equal(
    realpathSync(join(root, patchedPackage, "node_modules/ignore")),
    realpathSync(join(dirname(upstream), "ignore")),
  );
  // The hoisted ignore throws when loaded.
  await assertPatched(root);
});

test("a second run rewrites nothing", (context) => {
  const { root } = fixture(context, "store");
  patchGitSource(root);
  const link = readlinkSync(join(root, patchedPackage));
  const files = packageFiles.map((file) => statSync(join(root, patchedPackage, file)).ino);
  patchGitSource(root);
  assert.equal(readlinkSync(join(root, patchedPackage)), link);
  assert.deepEqual(
    packageFiles.map((file) => statSync(join(root, patchedPackage, file)).ino),
    files,
  );
});

test(
  "a rebuild killed at any step leaves the previous copy or the new one, whole",
  { timeout: 120_000 },
  async (context) => {
    const reference = fixture(context, "store");
    patchGitSource(reference.root);
    const fresh = copySnapshot(reference.root);
    const published = basename(
      dirname(dirname(realpathSync(join(reference.root, patchedPackage)))),
    );
    // Count the filesystem changes of a full rebuild, then kill one rebuild before each of the
    // first steps, one in the middle and each of the last steps: publishing, relinking, cleanup.
    const steps = Number((await killedBuild(withPreviousCopy(context).root, 0)).stdout);
    assert.ok(steps > 10, `a rebuild made only ${steps} filesystem changes`);
    const kills = [1, 2, Math.floor(steps / 2)].concat(
      Array.from({ length: 6 }, (_, index) => steps - 5 + index),
    );
    for (const step of kills) {
      const { root, previous } = withPreviousCopy(context);
      const result = await killedBuild(root, step);
      assert.equal(result.signal, "SIGKILL", `step ${step}: ${result.stderr}`);
      const copy = copySnapshot(root);
      assert.ok(
        isDeepStrictEqual(copy, previous) || isDeepStrictEqual(copy, fresh),
        `step ${step} left a mixed copy`,
      );
      // The next build completes the copy and removes the previous one and any leftovers.
      patchGitSource(root);
      assert.deepEqual(copySnapshot(root), fresh);
      assert.deepEqual(readdirSync(join(root, patchedCopies)), [published]);
    }
  },
);

test("concurrent builds publish one complete copy", { timeout: 60_000 }, async (context) => {
  const { root, store } = fixture(context, "store");
  const before = snapshot(store);
  const gate = join(root, "go");
  const builds = Array.from({ length: 4 }, (_, index) => run(gatedBuild(root, gate, index)));
  const exits: unknown[] = [];
  builds.forEach((build, index) => build.exited.then((result) => (exits[index] = result)));
  try {
    // Start every build at once, after each has loaded the script.
    while (!builds.every((_, index) => existsSync(`${gate}-${index}`))) {
      assert.deepEqual(exits.filter(Boolean), [], "a build exited before the gate opened");
      await new Promise((done) => setTimeout(done, 10));
    }
    writeFileSync(gate, "");
    for (const result of await Promise.all(builds.map((build) => build.exited)))
      assert.deepEqual(result, { code: 0, signal: null, stdout: "", stderr: "" });
  } finally {
    for (const build of builds) build.child.kill("SIGKILL");
  }
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

for (const [file, change] of [
  ["index.js", () => "changed upstream source"],
  ["package.json", (text: string) => JSON.stringify({ ...JSON.parse(text), type: "commonjs" })],
  ["models/index.cjs", (text: string) => `${text}\n// changed\n`],
] as const)
  test(`a changed upstream ${file} is refused before any write`, (context) => {
    const { root } = fixture(context, "direct");
    const path = join(installedPackage(root), file);
    const text = readFileSync(path, "utf8");
    rmSync(path);
    writeFileSync(path, change(text));
    assert.throws(() => patchGitSource(root), new RegExp(`unrecognized Git source: ${file}`));
    assert.equal(existsSync(join(root, ".build")), false);
  });

/**
 * An install of isomorphic-git. `store` keeps the package in a fake Bun global store and links it
 * through `node_modules/.bun` as Bun does, `direct` links `node_modules/isomorphic-git` straight to
 * the store entry, and `hoisted` installs it in the checkout's own `node_modules`. The package's
 * dependencies link to the real ones of this checkout.
 */
function fixture(
  context: TestContext,
  layout: "store" | "direct" | "hoisted",
  options: { linkManagers?: boolean; nestedIgnore?: boolean } = {},
) {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-patch-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, "checkout");
  mkdirSync(join(root, "node_modules/.bun"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  symlinkSync(buffer, join(root, "node_modules/buffer"), "junction");

  const store = layout === "hoisted" ? join(root, "node_modules") : join(scratch, "store");
  const entry = join(store, "isomorphic-git@1.44.5-0123456789abcdef");
  const modules = layout === "hoisted" ? store : join(entry, "node_modules");
  const pkg = join(modules, "isomorphic-git");
  for (const file of packageFiles) {
    const linked = options.linkManagers && file.startsWith("managers/");
    const target = join(pkg, linked ? `real-${file}` : file);
    mkdirSync(dirname(target), { recursive: true });
    // Pristine bytes, even when an earlier in-place build patched this checkout's install.
    writeFileSync(target, pristineSource(file, readFileSync(join(upstream, file), "utf8")));
  }
  if (options.linkManagers) symlinkSync("real-managers", join(pkg, "managers"), "junction");
  for (const name of readdirSync(dirname(upstream)))
    if (name !== "isomorphic-git" && !name.startsWith(".") && !existsSync(join(modules, name)))
      symlinkSync(realpathSync(join(dirname(upstream), name)), join(modules, name), "junction");
  if (options.nestedIgnore) {
    mkdirSync(join(pkg, "node_modules"));
    symlinkSync(
      realpathSync(join(modules, "ignore")),
      join(pkg, "node_modules/ignore"),
      "junction",
    );
    rmSync(join(modules, "ignore"));
    mkdirSync(join(modules, "ignore"));
    writeFileSync(
      join(modules, "ignore/package.json"),
      JSON.stringify({ name: "ignore", version: "7.0.5", main: "index.js" }),
    );
    writeFileSync(
      join(modules, "ignore/index.js"),
      'throw new Error("loaded the hoisted ignore");\n',
    );
  }

  if (layout === "direct") symlinkSync(pkg, join(root, "node_modules/isomorphic-git"), "junction");
  if (layout === "store") {
    symlinkSync(entry, join(root, "node_modules/.bun/isomorphic-git@1.44.5"), "junction");
    symlinkSync(
      ".bun/isomorphic-git@1.44.5/node_modules/isomorphic-git",
      join(root, "node_modules/isomorphic-git"),
      "junction",
    );
  }
  return { root, store };
}

/**
 * A store install whose `#isomorphic-git` link names a copy that an older build made, in the
 * directory where a build that rewrites its copy in place would write the new one.
 */
function withPreviousCopy(context: TestContext) {
  const { root } = fixture(context, "store");
  const copy = join(root, patchedCopies, "node_modules/isomorphic-git");
  for (const file of packageFiles) {
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    writeFileSync(join(copy, file), `previous ${file}`);
  }
  symlinkSync("patched/node_modules/isomorphic-git", join(root, patchedPackage));
  return { root, previous: copySnapshot(root) };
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

/** The copy that `#isomorphic-git` names in `root`. */
function copySnapshot(root: string) {
  return snapshot(realpathSync(join(root, patchedPackage)));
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

/** `patchGitSource(root)` in its own process, started once `gate` exists. */
function gatedBuild(root: string, gate: string, index: number) {
  return [
    process.execPath,
    "-e",
    `import(${JSON.stringify(script)}).then(({ patchGitSource }) => {
      const { existsSync, writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(`${gate}-${index}`)}, "");
      while (!existsSync(${JSON.stringify(gate)}));
      patchGitSource(${JSON.stringify(root)});
    });`,
  ];
}

/**
 * `patchGitSource(root)` under Node, killed just before its `step`th filesystem change; with step
 * 0 it finishes and prints how many changes it made. `syncBuiltinESMExports` carries the counting
 * wrappers into the script's named `node:fs` imports.
 */
async function killedBuild(root: string, step: number) {
  const code = `const fs = require("node:fs");
    let steps = 0;
    let armed = false;
    for (const name of ["mkdirSync", "writeFileSync", "symlinkSync", "renameSync", "rmSync"]) {
      const original = fs[name];
      fs[name] = (...args) => {
        if (armed && ++steps === ${step}) process.kill(process.pid, "SIGKILL");
        return original(...args);
      };
    }
    require("node:module").syncBuiltinESMExports();
    import(${JSON.stringify(script)}).then(({ patchGitSource }) => {
      armed = true;
      patchGitSource(${JSON.stringify(root)});
      process.stdout.write(String(steps));
    });`;
  const result = await run(["node", "-e", code]).exited;
  if (step === 0) assert.deepEqual([result.code, result.stderr], [0, ""]);
  return result;
}

function run([command, ...args]: readonly string[]) {
  const child = spawn(command!, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((done, fail) => {
    child.on("error", fail);
    child.on("close", (code, signal) => done({ code, signal, stdout, stderr }));
  });
  return { child, exited };
}
