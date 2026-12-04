import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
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
  const { root, store } = fixture(context, "hoisted", { nestedIgnore: "package" });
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

test("each copied entry resolves dependencies from its own directory first", (context) => {
  const { root, store } = fixture(context, "hoisted", { nestedIgnore: "managers" });
  const before = snapshot(store);
  patchGitSource(root);
  assert.deepEqual(snapshot(store), before);
  const installed = installedPackage(root);
  for (const entry of ["index.cjs", "managers/index.cjs"])
    assert.equal(
      createRequire(join(root, patchedPackage, entry)).resolve("ignore"),
      createRequire(join(installed, entry)).resolve("ignore"),
      entry,
    );
  assert.notEqual(
    createRequire(join(installed, "index.cjs")).resolve("ignore"),
    createRequire(join(installed, "managers/index.cjs")).resolve("ignore"),
  );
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
    const published = copyName(reference.root);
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
      // The next build completes the copy and removes what the killed one left. Only the copy
      // the link named before, here the previous one, may stay beside it.
      patchGitSource(root);
      assert.deepEqual(copySnapshot(root), fresh);
      assert.deepEqual(
        readdirSync(join(root, patchedCopies)).filter((entry) => entry !== "node_modules"),
        [published],
      );
    }
  },
);

test(
  "interleaved builds always leave the link on a complete copy",
  { timeout: 60_000 },
  async (context) => {
    const { root, modules, scratch } = fixture(context, "store");
    patchGitSource(root);
    // Each build sees another install of crc-32, so each publishes a copy of its own.
    relink(modules, "crc-32", join(scratch, "crc-32-first"));
    const paused = join(scratch, "paused");
    const resume = join(scratch, "resume");
    const started = join(scratch, "started");
    const reads = watchLink(root);
    const first = run(pausedBuild(root, paused, resume));
    const builds = [first];
    try {
      // The first build has published its copy and stops before it swaps the link.
      await waitFor(() => existsSync(paused), builds, 20_000, "the first build to pause");
      relink(modules, "crc-32", join(scratch, "crc-32-second"));
      builds.push(run(startedBuild(root, started)));
      await waitFor(() => existsSync(started), builds, 20_000, "the second build to start");
      // Give the second build time to reach the build lock before the first one goes on.
      await new Promise((done) => setTimeout(done, 300));
      writeFileSync(resume, "");
      const results = await within(
        Promise.all(builds.map((build) => build.exited)),
        30_000,
        "both builds to finish",
      );
      for (const result of results) assert.equal(result.code, 0, result.stderr);
    } finally {
      for (const build of builds) build.child.kill("SIGKILL");
      await reads.stop();
    }
    assert.deepEqual(reads.failures, []);
    assert.equal(brokenLink(root), undefined);
    // The second build keeps the first one's copy, which the link named before its swap.
    const entries = readdirSync(join(root, patchedCopies));
    assert.equal(entries.length, 2, entries.join(", "));
    assert.ok(entries.includes(copyName(root)));
    await assertPatched(root);
  },
);

test("concurrent builds publish one complete copy", { timeout: 60_000 }, async (context) => {
  const { root, store } = fixture(context, "store");
  const before = snapshot(store);
  const gate = join(root, "go");
  const builds = Array.from({ length: 4 }, (_, index) => run(gatedBuild(root, gate, index)));
  try {
    // Start every build at once, after each has loaded the script.
    await waitFor(
      () => builds.every((_, index) => existsSync(`${gate}-${index}`)),
      builds,
      20_000,
      "every build to load",
    );
    writeFileSync(gate, "");
    const results = await within(
      Promise.all(builds.map((build) => build.exited)),
      30_000,
      "every build to finish",
    );
    for (const result of results)
      assert.deepEqual(result, { code: 0, signal: null, stdout: "", stderr: "" });
  } finally {
    for (const build of builds) build.child.kill("SIGKILL");
  }
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

test("a build that never starts ends the wait, and the child is killed", async () => {
  const stalled = run([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  try {
    await assert.rejects(
      waitFor(() => false, [stalled], 300, "the stalled build to start"),
      /the stalled build to start did not happen within 300 ms/,
    );
  } finally {
    stalled.child.kill("SIGKILL");
  }
  assert.equal((await stalled.exited).signal, "SIGKILL");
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
 * dependencies link to the real ones of this checkout. `nestedIgnore` nests the real `ignore` in
 * the package, or in its `managers` directory, and hoists an `ignore@7.0.5` beside it.
 */
function fixture(
  context: TestContext,
  layout: "store" | "direct" | "hoisted",
  options: { linkManagers?: boolean; nestedIgnore?: "package" | "managers" } = {},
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
    const nested = join(pkg, options.nestedIgnore === "managers" ? "managers" : "", "node_modules");
    mkdirSync(nested, { recursive: true });
    symlinkSync(realpathSync(join(modules, "ignore")), join(nested, "ignore"), "junction");
    rmSync(join(modules, "ignore"));
    mkdirSync(join(modules, "ignore"));
    writeFileSync(
      join(modules, "ignore/package.json"),
      JSON.stringify({ name: "ignore", version: "7.0.5", main: "index.js" }),
    );
    writeFileSync(
      join(modules, "ignore/index.js"),
      options.nestedIgnore === "managers"
        ? "module.exports = () => ({});\n"
        : 'throw new Error("loaded the hoisted ignore");\n',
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
  return { root, store, modules, scratch };
}

/** Point dependency `name` in `modules` at a fresh copy of it at `copy`. */
function relink(modules: string, name: string, copy: string) {
  cpSync(realpathSync(join(modules, name)), copy, { recursive: true, dereference: true });
  rmSync(join(modules, name));
  symlinkSync(copy, join(modules, name), "junction");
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

/** The directory in `.build/patched` that holds the copy the link names. */
function copyName(root: string) {
  return basename(dirname(dirname(realpathSync(join(root, patchedPackage)))));
}

/** Why the link does not name a complete copy, or `undefined` when it does. */
function brokenLink(root: string) {
  try {
    const copy = realpathSync(join(root, patchedPackage));
    const missing = packageFiles.filter((file) => !existsSync(join(copy, file)));
    return missing.length ? `${copy} lacks ${missing.join(", ")}` : undefined;
  } catch (error) {
    return String(error);
  }
}

/** Check the link as a reader would, every millisecond, until `stop`. A failure must persist
 * for a second look, so a check that straddles two swaps does not count. */
function watchLink(root: string) {
  const failures: string[] = [];
  let watching = true;
  const loop = (async () => {
    while (watching) {
      const failure = brokenLink(root) && brokenLink(root);
      if (failure) failures.push(failure);
      await new Promise((done) => setTimeout(done, 1));
    }
  })();
  return {
    failures,
    stop: async () => {
      watching = false;
      await loop;
    },
  };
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

/** `patchGitSource(root)` in its own process, after it writes `started`. */
function startedBuild(root: string, started: string) {
  return [
    process.execPath,
    "-e",
    `import(${JSON.stringify(script)}).then(({ patchGitSource }) => {
      require("node:fs").writeFileSync(${JSON.stringify(started)}, "");
      patchGitSource(${JSON.stringify(root)});
    });`,
  ];
}

/**
 * `patchGitSource(root)` under Node, stopped before its second rename, after it has published its
 * copy and before it swaps the link: it writes `paused` and waits for `resume`.
 */
function pausedBuild(root: string, paused: string, resume: string) {
  const code = `const fs = require("node:fs");
    const { existsSync, renameSync, writeFileSync } = fs;
    let renames = 0;
    fs.renameSync = (...args) => {
      if (++renames === 2) {
        writeFileSync(${JSON.stringify(paused)}, "");
        while (!existsSync(${JSON.stringify(resume)}));
      }
      return renameSync(...args);
    };
    require("node:module").syncBuiltinESMExports();
    import(${JSON.stringify(script)}).then(({ patchGitSource }) =>
      patchGitSource(${JSON.stringify(root)}),
    );`;
  return ["node", "-e", code];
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

type Build = ReturnType<typeof run>;

/** Poll `ready` until it holds; fail when a build exits first or `timeout` ms pass. */
async function waitFor(
  ready: () => boolean,
  builds: readonly Build[],
  timeout: number,
  what: string,
) {
  const deadline = Date.now() + timeout;
  while (!ready()) {
    const exited = builds.find((build) => build.child.exitCode !== null || build.child.signalCode);
    if (exited) throw new Error(`a build exited before ${what}`);
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeout} ms`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

/** `promise`, or a failure once `timeout` ms pass. */
async function within<T>(promise: Promise<T>, timeout: number, what: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, fail) => {
    timer = setTimeout(
      () => fail(new Error(`${what} did not happen within ${timeout} ms`)),
      timeout,
    );
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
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
