import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { stageProgram } from "../../../tools/program-build-tools.ts";
import { namedWasiFixture } from "../../../tools/program-symbols-fixture.ts";
import { cappedWasiFixture } from "../../python/scripts/wasi-artifact-fixture.ts";
import {
  populateCoreutilsSnapshot,
  restoreCoreutilsSnapshot,
  verifyCoreutilsSnapshot,
  type CoreutilsSnapshotOptions,
} from "./staged-cache.ts";

function setupFixtureWorkspace(scratch: string) {
  const pkgRoot = resolve(scratch, "workspace/packages/coreutils");
  const releaseDir = resolve(scratch, "workspace/.build/coreutils/wasm32-wasip1/release");
  const snapshotDir = resolve(scratch, "disjoint-snapshot");
  mkdirSync(resolve(pkgRoot, "dist"), { recursive: true });
  mkdirSync(resolve(pkgRoot, "public/programs"), { recursive: true });
  mkdirSync(releaseDir, { recursive: true });

  const names = ["echo", "clear"] as const;
  writeFileSync(
    resolve(pkgRoot, "package-artifacts.json"),
    JSON.stringify({
      files: [
        "dist/echo.wasm",
        "dist/echo-program.json",
        "dist/echo-symbols.json",
        "dist/echo-symbols.ts",
        "dist/clear.wasm",
        "dist/clear-program.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    }),
  );

  // Build real staged outputs for `echo` (locale-bearing + symbols) and `clear` (no locale).
  const rawEcho = resolve(releaseDir, "echo.wasm");
  const rawClear = resolve(releaseDir, "clear.wasm");
  writeFileSync(rawEcho, namedWasiFixture(["_start", "outer"]));
  writeFileSync(`${rawEcho}.locales.json`, JSON.stringify({ program: "echo", ok: true }));
  writeFileSync(rawClear, cappedWasiFixture);
  stageProgram(
    rawEcho,
    [resolve(pkgRoot, "dist/echo.wasm"), resolve(pkgRoot, "public/programs/echo.wasm")],
    {},
    undefined,
    { emitSymbols: true },
  );
  stageProgram(
    rawClear,
    [resolve(pkgRoot, "dist/clear.wasm"), resolve(pkgRoot, "public/programs/clear.wasm")],
    {},
  );
  // Notices are freshly generated per run and must never enter the staged snapshot.
  writeFileSync(resolve(pkgRoot, "dist/THIRD_PARTY_NOTICES.txt"), "fresh notices\n");

  const options: CoreutilsSnapshotOptions = {
    pkgRoot,
    releaseDir,
    names,
    verifier: () => {},
    localeProof: (path, program) => {
      const parsed = JSON.parse(readFileSync(`${path}.locales.json`, "utf8")) as {
        program?: string;
      };
      assert.equal(parsed.program, program);
      return parsed;
    },
    usesLocales: (name) => name === "echo",
  };
  return { pkgRoot, releaseDir, snapshotDir, options };
}

test("populate and restore verify disjoint snapshots and recreate public/programs from dist bytes", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-staged-"));
  try {
    const { pkgRoot, releaseDir, snapshotDir, options } = setupFixtureWorkspace(scratch);
    const populated = populateCoreutilsSnapshot(snapshotDir, options);
    assert.ok(populated.includes("dist/echo.wasm.gz"));
    assert.ok(populated.includes("dist/echo.wasm.br"));
    assert.ok(populated.includes("dist/clear.wasm.gz"));
    assert.ok(populated.includes("dist/clear.wasm.br"));
    assert.ok(!existsSync(resolve(snapshotDir, "public")));
    assert.ok(!existsSync(resolve(snapshotDir, "dist/THIRD_PARTY_NOTICES.txt")));

    // Plant stale intermediate files in workspace output paths before restoring.
    writeFileSync(resolve(releaseDir, "stale.wasm"), "stale");
    writeFileSync(resolve(pkgRoot, "dist/stale.wasm"), "stale");
    writeFileSync(resolve(pkgRoot, "public/programs/stale.wasm"), "stale");

    restoreCoreutilsSnapshot(snapshotDir, options);

    assert.ok(!existsSync(resolve(releaseDir, "stale.wasm")));
    assert.ok(!existsSync(resolve(pkgRoot, "dist/stale.wasm")));
    assert.ok(!existsSync(resolve(pkgRoot, "public/programs/stale.wasm")));
    // public/programs/ is recreated identically from verified dist/ bytes.
    const distFiles = readdirSync(resolve(pkgRoot, "dist")).sort();
    const publicFiles = readdirSync(resolve(pkgRoot, "public/programs")).sort();
    assert.deepEqual(publicFiles, distFiles);
    for (const file of distFiles) {
      assert.deepEqual(
        readFileSync(resolve(pkgRoot, "public/programs", file)),
        readFileSync(resolve(pkgRoot, "dist", file)),
        file,
      );
    }
    assert.ok(existsSync(resolve(releaseDir, "echo.wasm.locales.json")));
    assert.ok(!existsSync(resolve(releaseDir, "clear.wasm.locales.json")));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("incomplete or mismatched snapshots fail closed even when intermediate caches are warm", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-staged-fail-"));
  try {
    const { pkgRoot, releaseDir, snapshotDir, options } = setupFixtureWorkspace(scratch);
    populateCoreutilsSnapshot(snapshotDir, options);

    // Pre-populate intermediate cache dirs alongside warm workspace raw/dist files.
    const localesCache = resolve(scratch, "workspace/.build/program-locales");
    const clearCache = resolve(scratch, "workspace/.build/clear");
    mkdirSync(localesCache, { recursive: true });
    mkdirSync(clearCache, { recursive: true });
    writeFileSync(resolve(localesCache, "warm.ftl"), "warm\n");
    writeFileSync(resolve(clearCache, "warm.bin"), "warm\n");
    const sentinel = resolve(pkgRoot, "dist/sentinel.keep");
    writeFileSync(sentinel, "untouched");

    const cases: readonly {
      label: string;
      mutate: () => () => void;
      pattern: RegExp;
    }[] = [
      {
        label: "missing raw wasm",
        mutate: () => {
          const target = resolve(snapshotDir, "raw/clear.wasm");
          const saved = readFileSync(target);
          rmSync(target);
          return () => writeFileSync(target, saved);
        },
        pattern: /ENOENT/,
      },
      {
        label: "missing locale proof",
        mutate: () => {
          const target = resolve(snapshotDir, "raw/echo.wasm.locales.json");
          const saved = readFileSync(target);
          rmSync(target);
          return () => writeFileSync(target, saved);
        },
        pattern: /ENOENT/,
      },
      {
        label: "missing .gz companion",
        mutate: () => {
          const target = resolve(snapshotDir, "dist/clear.wasm.gz");
          const saved = readFileSync(target);
          rmSync(target);
          return () => writeFileSync(target, saved);
        },
        pattern: /Missing required program companion: dist\/clear\.wasm\.gz/,
      },
      {
        label: "missing .br companion",
        mutate: () => {
          const target = resolve(snapshotDir, "dist/echo.wasm.br");
          const saved = readFileSync(target);
          rmSync(target);
          return () => writeFileSync(target, saved);
        },
        pattern: /Missing required program companion: dist\/echo\.wasm\.br/,
      },
      {
        label: "raw wasm disagrees with staged receipt input",
        mutate: () => {
          const target = resolve(snapshotDir, "raw/clear.wasm");
          const saved = readFileSync(target);
          writeFileSync(target, namedWasiFixture(["_start", "outer"]));
          return () => writeFileSync(target, saved);
        },
        pattern: /raw guest does not match staged receipt input: clear/,
      },
      {
        label: "snapshot caches public/programs",
        mutate: () => {
          const dir = resolve(snapshotDir, "public");
          mkdirSync(dir, { recursive: true });
          return () => rmSync(dir, { recursive: true, force: true });
        },
        pattern: /must not cache public\/programs/,
      },
      {
        label: "snapshot caches THIRD_PARTY_NOTICES.txt",
        mutate: () => {
          const target = resolve(snapshotDir, "dist/THIRD_PARTY_NOTICES.txt");
          writeFileSync(target, "stale notices\n");
          return () => rmSync(target, { force: true });
        },
        pattern: /must not cache THIRD_PARTY_NOTICES\.txt/,
      },
    ];

    for (const entry of cases) {
      const undo = entry.mutate();
      try {
        assert.throws(() => restoreCoreutilsSnapshot(snapshotDir, options), entry.pattern, entry.label);
        // Workspace paths must remain untouched when verification fails.
        assert.ok(existsSync(sentinel), `${entry.label}: workspace modified before verification`);
        assert.ok(existsSync(resolve(releaseDir, "echo.wasm")));
      } finally {
        undo();
      }
    }

    // Snapshot overlapping workspace paths is rejected.
    assert.throws(
      () => verifyCoreutilsSnapshot(resolve(pkgRoot, "dist"), options),
      /must be disjoint/,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
