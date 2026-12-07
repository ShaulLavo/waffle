import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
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
  buildLock,
  cleanPatchedCopies,
  installedPackage,
  patchedCopies,
  patchedPackage,
  patchGitSource,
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

/** isomorphic-git dependencies that the copy's entries do not import. */
const unimported = ["clean-git-ref", "crc-32", "minimisted", "readable-stream", "simple-get"];

test("an install without the dependencies the copy does not import still builds", async (context) => {
  const { root, modules } = fixture(context, "store");
  for (const name of unimported) rmSync(join(modules, name));
  patchGitSource(root);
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

for (const nestedIgnore of ["managers", "external"] as const)
  test(`each copied entry resolves dependencies from its real directory (${nestedIgnore})`, (context) => {
    const { root, store } = fixture(context, "hoisted", { nestedIgnore });
    const before = snapshot(store);
    patchGitSource(root);
    assert.deepEqual(snapshot(store), before);
    // Node resolves from a module's real path.
    const resolved = (entry: string) =>
      realpathSync(createRequire(realpathSync(entry)).resolve("ignore"));
    const installed = installedPackage(root);
    for (const entry of ["index.cjs", "managers/index.cjs"])
      assert.equal(
        resolved(join(root, patchedPackage, entry)),
        resolved(join(installed, entry)),
        entry,
      );
    assert.notEqual(
      resolved(join(installed, "index.cjs")),
      resolved(join(installed, "managers/index.cjs")),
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
    // first steps, one in the middle and each of the last steps: publishing and relinking.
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
      // The next build completes the copy, and cleaning removes what the killed one left.
      patchGitSource(root);
      assert.deepEqual(copySnapshot(root), fresh);
      cleanPatchedCopies(root);
      assert.deepEqual(readdirSync(join(root, patchedCopies)), [published]);
      assert.deepEqual(copySnapshot(root), fresh);
    }
  },
);

test(
  "a second build waits on the lock while the first publishes, and swaps the link last",
  { timeout: 60_000 },
  async (context) => {
    const { root, modules, scratch } = fixture(context, "store");
    patchGitSource(root);
    const link = join(root, patchedPackage);
    const initial = readlinkSync(link);
    // Each build sees another install of pako, so each publishes a copy of its own.
    relink(modules, "pako", join(scratch, "pako-first"));
    const paused = join(scratch, "paused");
    const resume = join(scratch, "resume");
    const busy = join(scratch, "busy");
    const reads = watchLink(root);
    const builds = [run(pausedBuild(root, paused, resume))];
    try {
      // The first build holds the lock, has published its copy and stops before its link swap.
      await waitFor(() => existsSync(paused), builds, 20_000, "the first build to pause");
      relink(modules, "pako", join(scratch, "pako-second"));
      builds.push(run(contendingBuild(root, busy)));
      await waitFor(() => existsSync(busy), builds, 20_000, "the second build to try the lock");
      assert.match(readFileSync(busy, "utf8"), /database is locked/);
      // The second build now waits for the lock, and the link still names the first copy.
      await new Promise((done) => setTimeout(done, 300));
      assert.equal(builds[1]!.child.exitCode, null);
      assert.equal(readlinkSync(link), initial);
      writeFileSync(resume, "");
      const results = await within(
        Promise.all(builds.map((build) => build.exited)),
        30_000,
        "both builds to finish",
      );
      for (const result of results) assert.equal(result.code, 0, result.stderr);
    } finally {
      await reap(builds);
      await reads.stop();
    }
    assert.deepEqual(reads.failures, []);
    // The second build swapped last: a build of the same install keeps its link.
    const last = readlinkSync(link);
    assert.notEqual(last, initial);
    patchGitSource(root);
    assert.equal(readlinkSync(link), last);
    // No build deleted a copy a reader may hold.
    assert.equal(readdirSync(join(root, patchedCopies)).length, 3);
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
    await reap(builds);
  }
  assert.deepEqual(snapshot(store), before);
  await assertPatched(root);
});

for (const [damage, apply] of [
  ["without complete", (copy: string) => rmSync(join(copy, "complete"))],
  [
    "without index.js",
    (copy: string) => rmSync(join(copy, "node_modules/isomorphic-git/index.js")),
  ],
  [
    "without its package",
    (copy: string) => rmSync(join(copy, "node_modules/isomorphic-git"), { recursive: true }),
  ],
  [
    "with a stray managers/package.json",
    (copy: string) =>
      writeFileSync(
        join(copy, "node_modules/isomorphic-git/managers/package.json"),
        '{ "type": "commonjs" }',
      ),
  ],
] as const)
  test(`a published copy ${damage} is neither reused nor replaced`, async (context) => {
    const { root } = fixture(context, "store");
    patchGitSource(root);
    const damaged = copyName(root);
    apply(join(root, patchedCopies, damaged));
    const left = snapshot(join(root, patchedCopies, damaged));
    patchGitSource(root);
    assert.equal(brokenLink(root), undefined);
    assert.match(copyName(root), new RegExp(`^${damaged}\\.[0-9a-f]{16}$`));
    assert.ok(existsSync(join(root, patchedCopies, copyName(root), "complete")));
    // The build left the damaged directory as it was, for `clean:patched`.
    assert.deepEqual(snapshot(join(root, patchedCopies, damaged)), left);
    await assertPatched(root);
  });

test(
  "a repair killed at any step leaves the link on a complete copy",
  { timeout: 300_000 },
  async (context) => {
    // The copy the link names lost its completion marker, so the next build repairs it.
    const damaged = () => {
      const { root } = fixture(context, "store");
      patchGitSource(root);
      rmSync(join(root, patchedCopies, copyName(root), "complete"));
      return root;
    };
    const fresh = copySnapshot(damaged());
    const steps = Number((await killedBuild(damaged(), 0)).stdout);
    assert.ok(steps > 10, `a repair made only ${steps} filesystem changes`);
    for (let step = 1; step <= steps; step++) {
      const root = damaged();
      const result = await killedBuild(root, step);
      assert.equal(result.signal, "SIGKILL", `step ${step}: ${result.stderr}`);
      assert.equal(brokenLink(root), undefined, `step ${step}`);
      assert.deepEqual(copySnapshot(root), fresh, `step ${step}`);
      patchGitSource(root);
      assert.ok(existsSync(join(root, patchedCopies, copyName(root), "complete")));
    }
  },
);

test("cleaning keeps only the copy the link names", async (context) => {
  const { root, modules, scratch } = fixture(context, "store");
  patchGitSource(root);
  relink(modules, "pako", join(scratch, "pako-other"));
  patchGitSource(root);
  // What a killed build leaves.
  mkdtempSync(join(root, patchedCopies, "tmp-"));
  assert.equal(readdirSync(join(root, patchedCopies)).length, 3);
  cleanPatchedCopies(root);
  assert.deepEqual(readdirSync(join(root, patchedCopies)), [copyName(root)]);
  await assertPatched(root);
});

for (const [earlier, poison] of [
  ["this build", (root: string, file: string) => readFileSync(join(root, patchedPackage, file))],
  [
    "a build before the racy-index rule",
    (_root: string, file: string) =>
      readFileSync(join(upstream, file), "utf8").replace(
        "  return staleness\n}",
        "  // Full precision plus the racy-index window: coarse or equal timestamps cannot\n  return staleness\n}",
      ),
  ],
] as const)
  test(`an install that ${earlier} patched in place is refused with the reinstall command`, async (context) => {
    const reference = fixture(context, "store");
    patchGitSource(reference.root);
    const { root, scratch } = fixture(context, "store");
    const installed = join(installedPackage(root), "index.cjs");
    rmSync(installed);
    writeFileSync(installed, poison(reference.root, "index.cjs"));
    const message = (() => {
      try {
        patchGitSource(root);
      } catch (error) {
        return (error as Error).message;
      }
      assert.fail("the poisoned install was accepted");
    })();
    assert.match(message, /index\.cjs was patched in place by an earlier Waffle build, which may/);
    assert.equal(existsSync(join(root, ".build")), false);
    // Run the printed command as given, from elsewhere, with a stand-in `bun` that records how
    // it was called; the fixture's path contains a space.
    const command = message.split("\n").at(-1)!.trim();
    mkdirSync(join(root, "packages/a b/node_modules"), { recursive: true });
    const bin = join(scratch, "bin");
    const record = join(scratch, "bun-call");
    mkdirSync(bin);
    mkdirSync(join(scratch, "tmp dir"));
    writeFileSync(
      join(bin, "bun"),
      '#!/bin/sh\nprintf \'%s\\n\' "$PWD" "$*" "$BUN_INSTALL_CACHE_DIR" "$(ls -A)" > "$RECORD"\n',
      { mode: 0o755 },
    );
    execFileSync("bash", ["-c", command], {
      cwd: scratch,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: join(scratch, "tmp dir"),
        RECORD: record,
      },
    });
    const [directory, args, cache, ...left] = readFileSync(record, "utf8").split("\n");
    assert.deepEqual([directory, args], [root, "install --frozen-lockfile"]);
    assert.ok(cache!.startsWith(join(scratch, "tmp dir/")), cache);
    assert.deepEqual(readdirSync(cache!), []);
    // Only the workspace files and the package's source are left for the install.
    assert.deepEqual(left.filter(Boolean).sort(), ["bun.lock", "package.json", "packages", "src"]);
    assert.deepEqual(readdirSync(join(root, "packages/a b")), []);
    // Bun reinstalls from the new cache, whose store has the upstream bytes.
    install(root, scratch, "store", {}, "new-store");
    patchGitSource(root);
    await assertPatched(root);
  });

test("an entry file linked out of its directory is refused", (context) => {
  const { root, scratch } = fixture(context, "store");
  const entry = join(installedPackage(root), "index.cjs");
  mkdirSync(join(scratch, "elsewhere"));
  copyFileSync(entry, join(scratch, "elsewhere/index.cjs"));
  rmSync(entry);
  symlinkSync(join(scratch, "elsewhere/index.cjs"), entry);
  assert.throws(
    () => patchGitSource(root),
    /isomorphic-git's index\.cjs links to .*elsewhere\/index\.cjs.*reinstall it:\n {2}cd '/s,
  );
  assert.equal(existsSync(join(root, ".build")), false);
});

test("source builds refuse Windows", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    assert.throws(() => patchGitSource(checkout), /Windows is not supported/);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("a build that never starts ends the wait, and the child is killed", async () => {
  const stalled = run([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  try {
    await assert.rejects(
      waitFor(() => false, [stalled], 300, "the stalled build to start"),
      /the stalled build to start did not happen within 300 ms/,
    );
  } finally {
    await reap([stalled]);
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
 * dependencies link to the real ones of this checkout. `nestedIgnore` puts the real `ignore` in
 * the package's `node_modules`, in `managers/node_modules`, or beside a `managers` linked outside
 * the package, and hoists an `ignore@7.0.5` beside the package.
 */
function fixture(
  context: TestContext,
  layout: "store" | "direct" | "hoisted",
  options: { linkManagers?: boolean; nestedIgnore?: "package" | "managers" | "external" } = {},
) {
  // A space in every path checks that nothing splits or unquotes one.
  const scratch = mkdtempSync(join(tmpdir(), "waffle git-patch-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, "checkout");
  mkdirSync(root);
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "bun.lock"), "");
  // The copy imports these in place of isomorphic-git's clean-git-ref, crc-32 and ZenFS join.
  mkdirSync(join(root, "src"));
  for (const module of ["git-ref-clean.ts", "git-crc32.ts", "git-path.ts"])
    copyFileSync(join(checkout, "src", module), join(root, "src", module));
  return { root, scratch, ...install(root, scratch, layout, options, "store") };
}

/** Install isomorphic-git into `root` as `fixture` describes, from the store `storeName`. */
function install(
  root: string,
  scratch: string,
  layout: "store" | "direct" | "hoisted",
  options: { linkManagers?: boolean; nestedIgnore?: "package" | "managers" | "external" },
  storeName: string,
) {
  mkdirSync(join(root, "node_modules/.bun"), { recursive: true });
  symlinkSync(buffer, join(root, "node_modules/buffer"));

  const store = layout === "hoisted" ? join(root, "node_modules") : join(scratch, storeName);
  const entry = join(store, "isomorphic-git@1.44.5-0123456789abcdef");
  const modules = layout === "hoisted" ? store : join(entry, "node_modules");
  const pkg = join(modules, "isomorphic-git");
  for (const file of packageFiles) {
    const linked = options.linkManagers && file.startsWith("managers/");
    const target = join(pkg, linked ? `real-${file}` : file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(upstream, file), target);
  }
  if (options.linkManagers) symlinkSync("real-managers", join(pkg, "managers"));
  for (const name of readdirSync(dirname(upstream)))
    if (name !== "isomorphic-git" && !name.startsWith(".") && !existsSync(join(modules, name)))
      symlinkSync(realpathSync(join(dirname(upstream), name)), join(modules, name));
  if (options.nestedIgnore === "external") {
    // `managers` links to a directory outside the package, whose own `node_modules` Node searches.
    cpSync(join(pkg, "managers"), join(scratch, "external/managers"), { recursive: true });
    rmSync(join(pkg, "managers"), { recursive: true });
    symlinkSync(join(scratch, "external/managers"), join(pkg, "managers"));
  }
  if (options.nestedIgnore) {
    const nested = {
      package: join(pkg, "node_modules"),
      managers: join(pkg, "managers/node_modules"),
      external: join(scratch, "external/node_modules"),
    }[options.nestedIgnore];
    mkdirSync(nested, { recursive: true });
    symlinkSync(realpathSync(join(modules, "ignore")), join(nested, "ignore"));
    rmSync(join(modules, "ignore"));
    mkdirSync(join(modules, "ignore"));
    writeFileSync(
      join(modules, "ignore/package.json"),
      JSON.stringify({ name: "ignore", version: "7.0.5", main: "index.js" }),
    );
    writeFileSync(
      join(modules, "ignore/index.js"),
      options.nestedIgnore === "package"
        ? 'throw new Error("loaded the hoisted ignore");\n'
        : "module.exports = () => ({});\n",
    );
  }

  if (layout === "direct") symlinkSync(pkg, join(root, "node_modules/isomorphic-git"));
  if (layout === "store") {
    symlinkSync(entry, join(root, "node_modules/.bun/isomorphic-git@1.44.5"));
    symlinkSync(
      ".bun/isomorphic-git@1.44.5/node_modules/isomorphic-git",
      join(root, "node_modules/isomorphic-git"),
    );
  }
  return { store, modules };
}

/** Point dependency `name` in `modules` at a fresh copy of it at `copy`. */
function relink(modules: string, name: string, copy: string) {
  cpSync(realpathSync(join(modules, name)), copy, { recursive: true, dereference: true });
  rmSync(join(modules, name));
  symlinkSync(copy, join(modules, name));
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
  for (const file of packageFiles.slice(1)) {
    const text = readFileSync(join(copy, file), "utf8");
    assert.doesNotMatch(text, /'(?:clean-git-ref|crc-32)'|zenfs|LGPL/, file);
  }
  for (const name of unimported) assert.ok(!existsSync(join(copy, "node_modules", name)), name);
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
 * `patchGitSource(root)` in its own process, after it tries the build lock without waiting and
 * writes the outcome to `busy`: `free`, or SQLite's error.
 */
function contendingBuild(root: string, busy: string) {
  return [
    process.execPath,
    "-e",
    `Promise.all([import(${JSON.stringify(script)}), import("node:sqlite")]).then(
      ([{ patchGitSource }, { DatabaseSync }]) => {
        const probe = new DatabaseSync(${JSON.stringify(join(root, buildLock))});
        let outcome = "free";
        try {
          probe.exec("PRAGMA busy_timeout = 0");
          probe.exec("BEGIN EXCLUSIVE");
          probe.exec("ROLLBACK");
        } catch (error) {
          outcome = error.message;
        }
        probe.close();
        const fs = require("node:fs");
        const tmp = ${JSON.stringify(`${busy}.tmp`)};
        fs.writeFileSync(tmp, outcome);
        fs.renameSync(tmp, ${JSON.stringify(busy)});
        patchGitSource(${JSON.stringify(root)});
      },
    );`,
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
  const build = run(["node", "-e", code]);
  try {
    const result = await within(build.exited, 30_000, `the build killed at step ${step} to exit`);
    if (step === 0) assert.deepEqual([result.code, result.stderr], [0, ""]);
    return result;
  } finally {
    await reap([build]);
  }
}

type Build = ReturnType<typeof run>;

/** Kill every build and wait until each has exited. */
async function reap(builds: readonly Build[]) {
  for (const build of builds) build.child.kill("SIGKILL");
  await Promise.allSettled(builds.map((build) => build.exited));
}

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
