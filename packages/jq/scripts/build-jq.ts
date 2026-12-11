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
import { releaseDownload } from "../../../tools/ci-release-download.ts";
import {
  stageProgram,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiBuildEnvironment,
  wasiTarget,
  type WasiBuildRecipe,
} from "../../../tools/program-build-tools.ts";
import { verifyLinkedInventoryArtifacts } from "../../../tools/wasi-command-startup-inventory.ts";
import {
  buildDirectory,
  familyRecipe,
  guestBinary,
  jqConfigureArgs,
  jqDepthMacros,
  jqWasiDepthLimit,
  jqWasiMaxMemoryBytes,
  jqWasiStackSizeBytes,
  packageRoot,
  source,
  sourceIdentity,
  sourceLock,
  targetDirectory,
  workspaceRoot,
} from "./build-config.ts";
import { generateJqNotices } from "./notices.ts";
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts";

export { packageRoot, source, sourceLock, workspaceRoot } from "./build-config.ts";

export const jqStartupRouteId = "jq-upstream-c" as const;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export const canonicalConfigOptionsLine = `#define JQ_CONFIG "${jqConfigureArgs.join(" ")}"\n`;

export type Execute = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown;

export interface JqBuildOptions {
  readonly recipe?: WasiBuildRecipe;
  readonly execute?: Execute;
  readonly verifier?: typeof verifyWasiGuest;
  readonly prepare?: (sourceDir: string) => Promise<void>;
  readonly sourceDirectory?: string;
  readonly buildDirectory?: string;
  readonly archivePath?: string;
  readonly jobs?: number;
}

function verifyExtractedLicenses(root: string): void {
  const jqCopy = readFileSync(resolve(root, sourceLock.upstream.licensePath));
  assert.equal(sha256(jqCopy), sourceLock.upstream.licenseSha256, "jq COPYING checksum");
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, "LICENSE.jq"))),
    sourceLock.upstream.licenseSha256,
    "staged LICENSE.jq checksum",
  );
  const onig = sourceLock.upstream.bundled.oniguruma;
  const onigCopy = readFileSync(resolve(root, onig.licensePath));
  assert.equal(sha256(onigCopy), onig.licenseSha256, "oniguruma COPYING checksum");
  assert.equal(
    sha256(readFileSync(resolve(packageRoot, "licenses/oniguruma-COPYING.txt"))),
    onig.licenseSha256,
    "staged oniguruma-COPYING.txt checksum",
  );
  for (const notice of onig.sourceNotices) {
    const sourceText = readFileSync(resolve(root, notice.sourcePath), "utf8");
    const header = sourceText.match(/\/\*-\n \* Copyright \(c\) [\s\S]*?\n \*\//)?.[0];
    assert.ok(header, `Missing Oniguruma source notice: ${notice.sourcePath}`);
    const staged = readFileSync(resolve(packageRoot, "licenses", notice.fileName));
    assert.equal(staged.toString("utf8"), `${header}\n`, notice.sourcePath);
    assert.equal(sha256(staged), notice.sha256, notice.fileName);
  }
}

async function readOrDownloadArchive(archivePath?: string): Promise<Uint8Array> {
  if (archivePath) {
    const localBytes = readFileSync(archivePath);
    assert.equal(
      sha256(localBytes),
      sourceLock.upstream.archiveSha256,
      "jq local archive checksum",
    );
    return localBytes;
  }
  const response = await releaseDownload(sourceLock.upstream.archive, { timeoutMs: 60_000 });
  assert.ok(response.ok, `jq source download failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(sha256(bytes), sourceLock.upstream.archiveSha256, "jq source archive checksum");
  return bytes;
}

export async function prepareJqSource(targetSource = source, archivePath?: string): Promise<void> {
  const receipt = resolve(targetSource, ".waffle-source");
  if (existsSync(receipt)) {
    assert.equal(readFileSync(receipt, "utf8"), sourceIdentity);
    verifyExtractedLicenses(targetSource);
    return;
  }
  assert.ok(!existsSync(targetSource), `Unverified jq source directory: ${targetSource}`);
  const bytes = await readOrDownloadArchive(archivePath);
  const parent = dirname(targetSource);
  mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(resolve(parent, ".jq-source-"));
  const archive = resolve(scratch, "jq.tar.gz");
  const unpacked = resolve(scratch, "unpacked");
  mkdirSync(unpacked);
  writeFileSync(archive, bytes);
  try {
    execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", unpacked]);
    verifyExtractedLicenses(unpacked);
    renameSync(unpacked, targetSource);
    writeFileSync(receipt, sourceIdentity);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function libtoolLinkFlags(flags: readonly string[]): string[] {
  // Pass object files directly to wasm-ld via -Wl, so libtool never drops them
  // when linking the final jq command or packs them into static libjq.a.
  return flags.map((flag) => (flag.endsWith(".o") ? `-Wl,${flag}` : flag));
}

function jqCompilerFlags(
  sourceDir: string,
  buildDir: string,
  sysroot: string,
  sdk: string,
  cFlags: readonly string[],
  cLinkFlags: readonly string[],
): { readonly cflags: string; readonly ldflags: string } {
  const targetFlags = `--target=${wasiTarget} --sysroot=${sysroot}`;
  const depthDefines = jqDepthMacros.map((macro) => `-D${macro}=${jqWasiDepthLimit}`);
  const prefixMaps = [
    `-ffile-prefix-map=${sourceDir}=jq-${sourceLock.upstream.version}`,
    `-ffile-prefix-map=${buildDir}=jq-build`,
    `-ffile-prefix-map=${sysroot}=wasi-sysroot`,
    `-ffile-prefix-map=${sdk}=wasi-sdk`,
  ];
  const cflags = [targetFlags, "-Oz", "-D_WASI_EMULATED_SIGNAL"]
    .concat(cFlags, depthDefines, prefixMaps)
    .join(" ");
  const ldflags = [
    targetFlags,
    "--no-wasm-opt",
    `-Wl,--max-memory=${jqWasiMaxMemoryBytes}`,
    `-Wl,-z,stack-size=${jqWasiStackSizeBytes}`,
    "-lwasi-emulated-signal",
  ]
    .concat(libtoolLinkFlags(cLinkFlags))
    .join(" ");
  return { cflags, ldflags };
}

export async function buildJq(options: JqBuildOptions = {}): Promise<string> {
  const recipe = options.recipe ?? familyRecipe;
  const sourceDir = options.sourceDirectory ?? source;
  const buildDir = options.buildDirectory ?? buildDirectory;
  const prepare = options.prepare ?? ((dir: string) => prepareJqSource(dir, options.archivePath));
  const execute = options.execute ?? execFileSync;
  const verifier = options.verifier ?? verifyWasiGuest;
  const jobs = options.jobs ?? 4;

  await prepare(sourceDir);
  const config = wasiBuildConfiguration(recipe, { commandCwd: true });
  const inherited = wasiBuildEnvironment(recipe, targetDirectory, { commandCwd: true });
  const { cflags, ldflags } = jqCompilerFlags(
    sourceDir,
    buildDir,
    config.sysroot,
    config.sdk,
    config.cFlags,
    config.cLinkFlags,
  );
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    CC: config.linker,
    AR: resolve(config.sdk, "bin/llvm-ar"),
    RANLIB: resolve(config.sdk, "bin/llvm-ranlib"),
    NM: resolve(config.sdk, "bin/llvm-nm"),
    STRIP: resolve(config.sdk, "bin/llvm-strip"),
    ARFLAGS: "crD",
    CFLAGS: cflags,
    LDFLAGS: ldflags,
    LC_ALL: "C",
    TZ: "UTC",
    SOURCE_DATE_EPOCH: "0",
  };

  if (options.execute === undefined) {
    rmSync(buildDir, { recursive: true, force: true });
    mkdirSync(buildDir, { recursive: true });
  }

  execute(resolve(sourceDir, "configure"), jqConfigureArgs, {
    cwd: buildDir,
    env,
    stdio: "inherit",
  });

  if (options.execute === undefined) {
    const generatedSrc = resolve(buildDir, "src");
    mkdirSync(generatedSrc, { recursive: true });
    // Pre-populate src/config_opts.inc with canonical configure args so host paths
    // never enter jq --build-configuration or the final Wasm binary.
    writeFileSync(resolve(generatedSrc, "config_opts.inc"), canonicalConfigOptionsLine);
  }

  execute("make", ["-C", buildDir, `-j${jobs}`], {
    cwd: workspaceRoot,
    env,
    stdio: "inherit",
  });

  const guest = resolve(buildDir, "jq");
  verifier(guest, { sdk: config.sdk, commandCwd: "shared" });
  if (options.verifier === undefined) {
    verifyLinkedInventoryArtifacts([{ routeId: jqStartupRouteId, wasmPath: guest }], {
      sdk: config.sdk,
    });
  }
  return guest;
}

export function stageJq(guest = guestBinary, distDirectory = resolve(packageRoot, "dist")) {
  mkdirSync(distDirectory, { recursive: true });
  const config = wasiBuildConfiguration(familyRecipe, { commandCwd: true });
  const destination = resolve(distDirectory, "jq.wasm");
  const derivation = stageProgram(
    guest,
    destination,
    { sdk: config.sdk, commandCwd: "shared" },
    undefined,
    { prepare: wafflifyPreparation },
  );
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: sourceLock.upstream.version,
    upstreamRevision: sourceLock.upstream.revision,
    archiveSha256: sourceLock.upstream.archiveSha256,
    wasiDepthLimit: jqWasiDepthLimit,
    startupRouteId: jqStartupRouteId,
    commandCwd: "shared",
    libcRecipeIdentity: config.identity,
    libcSha256: sha256(readFileSync(resolve(config.sysroot, "lib", wasiTarget, "libc.a"))),
    commandCwdObjectSha256: sha256(readFileSync(config.commandCwdObject)),
    rawBytes: derivation.input.bytes,
    strippedBytes: derivation.output.bytes,
    brotliBytes: statSync(`${destination}.br`).size,
    gzipBytes: statSync(`${destination}.gz`).size,
    strippedSha256: derivation.output.sha256,
    operation: derivation.operation,
    transformer: derivation.transformer,
  };
  writeFileSync(resolve(distDirectory, "jq.sizes.json"), `${JSON.stringify(sizes, null, 2)}\n`);
  generateJqNotices(distDirectory);
  return sizes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes("--prepare")) {
    await prepareJqSource();
  } else {
    const guest = await buildJq();
    console.log(JSON.stringify(stageJq(guest)));
  }
}
