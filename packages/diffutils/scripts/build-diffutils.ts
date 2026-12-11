import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  stageProgram,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiBuildEnvironment,
  wasiTarget,
  type WasiBuildRecipe,
} from "../../../tools/program-build-tools.ts";
import {
  buildDirectory,
  familyRecipe,
  packageRoot,
  releaseDirectory,
  source,
  sourceLock,
  workspaceRoot,
} from "./build-config.ts";
import { generateDiffutilsNotices } from "./notices.ts";
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts";

export { packageRoot, source, workspaceRoot } from "./build-config.ts";
const patch = resolve(packageRoot, "patches/gnu-wasi.patch");
const receipt = resolve(source, ".waffle-source");
const sourceIdentity = createHash("sha256")
  .update(sourceLock.upstream.archiveSha256)
  .update(readFileSync(patch))
  .digest("hex");

export type Execute = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown;

export interface DiffutilsBuildOptions {
  readonly recipe?: WasiBuildRecipe;
  readonly buildDir?: string;
  readonly execute?: Execute;
  readonly verifier?: typeof verifyWasiGuest;
  readonly prepare?: () => Promise<void>;
}

async function fetchUpstreamBytes(): Promise<Uint8Array> {
  const response = await fetch(sourceLock.upstream.archive);
  assert.ok(response.ok, `GNU diffutils source download failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function downloadSource(): Promise<Uint8Array> {
  const localArchive = process.env.WAFFLE_UPSTREAM_ARCHIVE;
  const bytes = localArchive
    ? new Uint8Array(readFileSync(localArchive))
    : await fetchUpstreamBytes();
  const actual = createHash("sha256").update(bytes).digest("hex");
  assert.equal(actual, sourceLock.upstream.archiveSha256, "GNU diffutils archive checksum");
  return bytes;
}

export async function prepareDiffutilsSource() {
  if (existsSync(receipt)) {
    assert.equal(readFileSync(receipt, "utf8"), sourceIdentity);
    return;
  }
  assert.ok(!existsSync(source), `Unverified GNU diffutils source directory: ${source}`);
  const bytes = await downloadSource();
  const build = resolve(packageRoot, ".build");
  mkdirSync(build, { recursive: true });
  const archive = resolve(build, "diffutils.tar.xz");
  const scratch = mkdtempSync(resolve(build, "source-"));
  writeFileSync(archive, bytes);
  try {
    execFileSync("tar", ["-xJf", archive, "--strip-components=1", "-C", scratch]);
    execFileSync("patch", ["--batch", "--forward", "-p1", "-d", scratch], {
      input: readFileSync(patch),
    });
    mkdirSync(dirname(source), { recursive: true });
    renameSync(scratch, source);
    writeFileSync(receipt, sourceIdentity);
  } finally {
    rmSync(archive, { force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function buildDiffutils(options: DiffutilsBuildOptions = {}) {
  const recipe = options.recipe ?? familyRecipe;
  const activeBuildDir = options.buildDir ?? buildDirectory;
  const activeReleaseDir = options.buildDir ? resolve(options.buildDir, "src") : releaseDirectory;
  const prepare = options.prepare ?? prepareDiffutilsSource;
  const execute = options.execute ?? execFileSync;
  const verifier = options.verifier ?? verifyWasiGuest;
  await prepare();
  const config = wasiBuildConfiguration(recipe, { commandCwd: true });
  const inherited = wasiBuildEnvironment(recipe, ".build/diffutils", { commandCwd: true });
  const targetFlags = `--target=${wasiTarget} --sysroot=${config.sysroot}`;
  const ldFlags = [targetFlags, "-Wl,--max-memory=268435456"]
    .concat(config.cLinkFlags, [
      "-lwasi-emulated-mman",
      "-lwasi-emulated-signal",
      "-lwasi-emulated-process-clocks",
    ])
    .join(" ");
  const env = {
    ...inherited,
    CC: config.linker,
    CFLAGS: [
      targetFlags,
      "-Oz",
      "-D_WASI_EMULATED_MMAN",
      "-D_WASI_EMULATED_SIGNAL",
      "-D_WASI_EMULATED_PROCESS_CLOCKS",
    ]
      .concat(config.cFlags)
      .join(" "),
    LDFLAGS: ldFlags,
  };
  mkdirSync(activeBuildDir, { recursive: true });
  execute(
    resolve(source, "configure"),
    [
      "--host=wasm32-wasip1",
      "--disable-nls",
      "--disable-rpath",
      "--without-libiconv-prefix",
      "--without-libintl-prefix",
      "gl_cv_func_strcasecmp_works=yes",
    ],
    { cwd: activeBuildDir, env, stdio: "inherit" },
  );
  execute("make", ["-C", resolve(activeBuildDir, "lib"), "-j2"], {
    cwd: workspaceRoot,
    env,
    stdio: "inherit",
  });
  if (options.execute === undefined) {
    // Automake does not relink existing executables when only LDFLAGS changes.
    rmSync(resolve(activeReleaseDir, "diff"), { force: true });
    rmSync(resolve(activeReleaseDir, "cmp"), { force: true });
  }
  execute("make", ["-C", activeReleaseDir, "-j2", "paths.h", "version.h", "diff", "cmp"], {
    cwd: workspaceRoot,
    env,
    stdio: "inherit",
  });
  verifier(resolve(activeReleaseDir, "diff"), { sdk: config.sdk, commandCwd: "shared" });
  verifier(resolve(activeReleaseDir, "cmp"), { sdk: config.sdk, commandCwd: "shared" });
}

interface ProgramSize {
  readonly rawBytes: number;
  readonly strippedBytes: number;
  readonly brotliBytes: number;
  readonly strippedSha256: string;
}

function stageGuest(program: "diff" | "cmp", sdk: string): ProgramSize {
  const guest = resolve(releaseDirectory, program);
  const destination = resolve(packageRoot, `dist/${program}.wasm`);
  const derivation = stageProgram(
    guest,
    destination,
    { sdk, commandCwd: "shared" },
    undefined,
    { prepare: wafflifyPreparation },
  );
  return {
    rawBytes: derivation.input.bytes,
    strippedBytes: derivation.output.bytes,
    brotliBytes: statSync(`${destination}.br`).size,
    strippedSha256: derivation.output.sha256,
  };
}

export function stageDiffutils() {
  mkdirSync(resolve(packageRoot, "dist"), { recursive: true });
  const config = wasiBuildConfiguration(familyRecipe, { commandCwd: true });
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: sourceLock.upstream.version,
    archiveSha256: sourceLock.upstream.archiveSha256,
    programs: { diff: stageGuest("diff", config.sdk), cmp: stageGuest("cmp", config.sdk) },
  };
  writeFileSync(
    resolve(packageRoot, "dist/diffutils.sizes.json"),
    `${JSON.stringify(sizes, null, 2)}\n`,
  );
  generateDiffutilsNotices();
  return sizes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildDiffutils();
  console.log(JSON.stringify(stageDiffutils()));
}
