import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { releaseDownload, saveReleaseResponse } from "../../../tools/ci-release-download.ts";
import { buildServer } from "./build-server.ts";

const server = resolve(import.meta.dir, "../server");
const muslTargets = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"];
const cargoAbout = "cargo-about-0.9.3-x86_64-unknown-linux-musl";
const cargoAboutHash = "3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4";

async function inventory(directory: string, targets: readonly string[]): Promise<string> {
  const archive = join(directory, "cargo-about.tar.gz");
  const response = await releaseDownload(
    `https://github.com/EmbarkStudios/cargo-about/releases/download/0.9.3/${cargoAbout}.tar.gz`,
  );
  if (!response.ok) throw new Error(`cargo-about download failed: HTTP ${response.status}`);
  await saveReleaseResponse(archive, response);
  const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (hash !== cargoAboutHash) throw new Error("cargo-about archive SHA-256 mismatch");
  execFileSync("tar", ["-xf", archive, "-C", directory, `${cargoAbout}/cargo-about`]);

  const licenses = join(directory, "dependency-licenses.txt");
  execFileSync(
    join(directory, cargoAbout, "cargo-about"),
    [
      "generate",
      "--locked",
      "--fail",
      "--output-file",
      licenses,
      ...targets.flatMap((target) => ["--target", target]),
      "licenses.hbs",
    ],
    { cwd: server, stdio: "inherit" },
  );
  return licenses;
}

const [out, ...targets] = process.argv.slice(2);
if (!out || !targets.length || targets.some((target) => !muslTargets.includes(target)))
  throw new Error("Usage: bun scripts/stage-server.ts DIR MUSL_TARGET [MUSL_TARGET]");

const output = resolve(out);
mkdirSync(output);
const scratch = mkdtempSync(join(output, "license-tool-"));
try {
  const licenses = await inventory(scratch, targets);
  for (const target of targets) {
    const binary = buildServer(["--target", target]);
    const stage = join(output, target);
    mkdirSync(stage);
    copyFileSync(binary, join(stage, "waffle-relay"));
    copyFileSync(resolve(server, "../LICENSE"), join(stage, "LICENSE"));
    copyFileSync(licenses, join(stage, "dependency-licenses.txt"));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
