// Builds real curl, unmodified, as a sockets-profile Waffle program for end-to-end network tests:
// musl's resolver asks the kernel DNS forwarder, and its connects leave through the process's
// egress record. Plain HTTP only. The output is cached by this file and the sysroot identity.
//
//   bun scripts/curl-fixture.ts   prints the path of the built curl.wasm
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { releaseDownload } from "../../../tools/ci-release-download.ts";
import {
  wasiBuildConfiguration,
  wasiSjljLinkFlags,
  wasiSysrootCommand,
  type WasiBuildRecipe,
} from "../../../tools/program-build-tools.ts";

const CURL = {
  version: "8.17.0",
  archive: "https://github.com/curl/curl/releases/download/curl-8_17_0/curl-8.17.0.tar.xz",
  sha256: "955f6e729ad6b3566260e8fef68620e76ba3c31acf0a18524416a185acf77992",
  bytes: 2_797_000,
} as const;

/** Everything a plain-HTTP client does not need, so the build has no third-party library. */
const CONFIGURE_FLAGS = [
  "--host=wasm32-unknown-wasi",
  "--build=x86_64-pc-linux-gnu",
  "--disable-shared",
  "--enable-static",
  "--without-ssl",
  "--without-libpsl",
  "--without-zlib",
  "--without-brotli",
  "--without-zstd",
  "--without-nghttp2",
  "--without-libidn2",
  "--without-librtmp",
  "--without-libssh2",
  "--disable-ldap",
  "--disable-docs",
  "--disable-manual",
  "--disable-threaded-resolver",
  "--disable-ntlm",
  "--disable-netrc",
  "--disable-progress-meter",
] as const;

/** curl calls signal() and clock(); wasi-libc ships both as opt-in emulations. */
const EMULATIONS = ["-D_WASI_EMULATED_SIGNAL", "-D_WASI_EMULATED_PROCESS_CLOCKS"] as const;
const EMULATION_LIBS = ["-lwasi-emulated-signal", "-lwasi-emulated-process-clocks"] as const;

const DOWNLOAD_TIMEOUT_MS = 180_000;
const CONFIGURE_TIMEOUT_MS = 600_000;
const MAKE_TIMEOUT_MS = 900_000;
const MAKE_JOBS = "16";

const monorepoRoot = resolve(import.meta.dir, "../../..");
const recipe: WasiBuildRecipe = {
  root: monorepoRoot,
  waffle: resolve(monorepoRoot, "packages/waffle"),
};

function run(command: string, args: readonly string[], cwd: string, timeout: number): void {
  execFileSync(command, args, { cwd, timeout, stdio: ["ignore", "ignore", "inherit"] });
}

async function download(path: string): Promise<void> {
  const response = await releaseDownload(CURL.archive, {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    expectedSha256: CURL.sha256,
  });
  if (!response.ok) throw new Error(`curl archive download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== CURL.bytes || digest !== CURL.sha256)
    throw new Error("curl archive size or SHA-256 mismatch");
  writeFileSync(path, bytes);
}

/**
 * Configure and make curl in `work` against the sockets sysroot. libtool refuses a bare object
 * among a library's dependencies, so the sockets object goes in as a one-member archive.
 */
function build(work: string, archive: string): string {
  const config = wasiBuildConfiguration(recipe, { sockets: true });
  const ar = join(config.sdk, "bin/llvm-ar");
  // `config.cLinkFlags` would add the sockets object itself; it goes in as the archive instead.
  const libs = join(work, "lib");
  mkdirSync(libs);
  run(ar, ["rcs", join(libs, "libwaffle_sockets.a"), config.socketsObject], work, MAKE_TIMEOUT_MS);
  run("tar", ["-xJf", archive, "-C", work], work, MAKE_TIMEOUT_MS);
  const source = join(work, `curl-${CURL.version}`);
  const target = `--target=${config.target}`;
  const sysroot = `--sysroot=${config.sysroot}`;
  const env = {
    ...process.env,
    CC: config.linker,
    AR: ar,
    RANLIB: join(config.sdk, "bin/llvm-ranlib"),
    CFLAGS: [target, sysroot, "-O2"].concat(EMULATIONS, config.cFlags).join(" "),
    LDFLAGS: [target, sysroot, `-L${libs}`].join(" "),
    LIBS: ["-lwaffle_sockets"].concat(EMULATION_LIBS, wasiSjljLinkFlags).join(" "),
  };
  execFileSync(join(source, "configure"), CONFIGURE_FLAGS, {
    cwd: source,
    env,
    timeout: CONFIGURE_TIMEOUT_MS,
    stdio: ["ignore", "ignore", "inherit"],
  });
  execFileSync("make", ["-j", MAKE_JOBS], {
    cwd: source,
    env,
    timeout: MAKE_TIMEOUT_MS,
    stdio: ["ignore", "ignore", "inherit"],
  });
  return join(source, "src/curl");
}

/** The built curl.wasm, building it first if this source and sysroot have none yet. */
export async function curlFixture(): Promise<string> {
  const [command, args] = wasiSysrootCommand(recipe);
  execFileSync(command, args, { stdio: ["ignore", "ignore", "inherit"] });
  const config = wasiBuildConfiguration(recipe, { sockets: true });
  // This file pins the source, flags and steps; the identity pins the sysroot and its objects.
  const key = createHash("sha256")
    .update(readFileSync(import.meta.path))
    .update(config.identity)
    .digest("hex");
  const cache = resolve(monorepoRoot, ".build/curl-fixture");
  const output = join(cache, key, "curl.wasm");
  if (existsSync(output)) return output;
  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(join(cache, `${key}.work-`));
  try {
    const archive = join(work, "curl.tar.xz");
    await download(archive);
    const built = build(work, archive);
    mkdirSync(join(cache, key), { recursive: true });
    renameSync(built, output);
    return output;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(await curlFixture());
