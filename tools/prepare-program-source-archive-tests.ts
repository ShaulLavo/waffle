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

const download: typeof releaseDownload = async (url, options) => {
  const candidates = mirrors.get(url) ?? [url];
  const failures: unknown[] = [];
  for (const candidate of candidates) {
    try {
      const response = await releaseDownload(candidate, { ...options, timeoutMs: 30_000 });
      if (response.ok) return response;
      await response.body?.cancel();
      failures.push(new Error(`HTTP ${response.status} for ${candidate}`));
    } catch (error) {
      failures.push(error);
    }
  }
  throw new AggregateError(failures, `Unable to stage ${url}`);
};

const root = resolve(import.meta.dirname, "..");
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const packages = ["coreutils", "diffutils", "ripgrep"];
await Promise.all(
  packages.map((name) =>
    ensurePinnedUpstreamPayloads(root, commit, `packages/${name}`, [], { download }),
  ),
);
