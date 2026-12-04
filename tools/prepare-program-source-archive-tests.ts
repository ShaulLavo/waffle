import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { releaseDownload } from "./ci-release-download.ts";
import { ensurePinnedUpstreamPayloads } from "./program-source-archive.ts";

const mirrors = new Map<string, readonly string[]>([
  [
    "https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz",
    [
      "https://invisible-island.net/archives/ncurses/ncurses-6.6.tar.gz",
      "https://mirrors.kernel.org/gnu/ncurses/ncurses-6.6.tar.gz",
    ],
  ],
  [
    "https://ftp.gnu.org/gnu/diffutils/diffutils-3.12.tar.xz",
    [
      "https://deb.debian.org/debian/pool/main/d/diffutils/diffutils_3.12.orig.tar.xz",
      "https://mirrors.kernel.org/gnu/diffutils/diffutils-3.12.tar.xz",
    ],
  ],
]);

const download: typeof releaseDownload = (url, options) =>
  releaseDownload(url, { ...options, timeoutMs: 30_000 });

const root = resolve(import.meta.dirname, "..");
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const options = { download, mirrors };
const [ripgrep] = await Promise.all([
  ensurePinnedUpstreamPayloads(root, commit, "packages/ripgrep", [], options),
  ensurePinnedUpstreamPayloads(root, commit, "packages/coreutils", [], options),
  ensurePinnedUpstreamPayloads(root, commit, "packages/diffutils", [], options),
]);

function fetchCargo(manifest?: string): void {
  const args = ["fetch", "--locked"];
  if (manifest) args.push("--manifest-path", manifest);
  execFileSync("cargo", args, { cwd: root, stdio: "inherit" });
}

if (!process.argv.includes("--archives-only")) {
  assert.equal(ripgrep.length, 1, "expected one pinned ripgrep archive");
  fetchCargo();
  fetchCargo("packages/sed/Cargo.toml");
  execFileSync("node", ["packages/coreutils/scripts/prepare-checksum-source.ts"], {
    cwd: root,
    stdio: "inherit",
  });
  fetchCargo("packages/coreutils/crates/checksums/Cargo.toml");
  execFileSync("node", ["packages/coreutils/scripts/prepare-utilities-source.ts"], {
    cwd: root,
    stdio: "inherit",
  });
  fetchCargo("packages/coreutils/crates/utilities/Cargo.toml");
  execFileSync("node", ["packages/ripgrep/scripts/build-rg.ts", "--prepare-only"], {
    cwd: root,
    env: { ...process.env, WAFFLE_UPSTREAM_ARCHIVE: ripgrep[0]!.path },
    stdio: "inherit",
  });
  fetchCargo("packages/ripgrep/.sources/ripgrep/Cargo.toml");
}
