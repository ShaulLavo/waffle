import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { wasiLibcNotices } from "../../../tools/program-notices.ts";
import { packageRoot, sourceLock } from "./build-config.ts";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readVerifiedFile(path: string, expectedSha256: string, label: string): string {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), expectedSha256, `${label} license SHA-256 mismatch`);
  return bytes.toString("utf8");
}

export function generateJqNotices(distDirectory = resolve(packageRoot, "dist")): string {
  const jqLicense = readVerifiedFile(
    resolve(packageRoot, "LICENSE.jq"),
    sourceLock.upstream.licenseSha256,
    "LICENSE.jq",
  );
  const onig = sourceLock.upstream.bundled.oniguruma;
  const onigLicense = readVerifiedFile(
    resolve(packageRoot, "licenses/oniguruma-COPYING.txt"),
    onig.licenseSha256,
    "licenses/oniguruma-COPYING.txt",
  );
  const onigSourceSections = onig.sourceNotices.map(({ sourcePath, fileName, sha256 }) => {
    const license = readVerifiedFile(resolve(packageRoot, "licenses", fileName), sha256, fileName);
    return `## Oniguruma / ${sourcePath}\n\n${license}\n`;
  });

  const sections = [
    [
      "# jq third-party notices",
      "",
      `## jq ${sourceLock.upstream.version}`,
      "",
      `Repository: ${sourceLock.upstream.repository}`,
      `Revision: ${sourceLock.upstream.revision}`,
      `Archive: ${sourceLock.upstream.archive}`,
      `Archive SHA-256: ${sourceLock.upstream.archiveSha256}`,
      `License: ${sourceLock.upstream.license}`,
      "Note: jq docs/ (CC-BY-3.0) are excluded via --disable-docs.",
      "",
      jqLicense,
      "",
    ].join("\n"),
    [
      `## ${onig.name} ${onig.version}`,
      "",
      `Bundled in: ${sourceLock.upstream.archive} (${onig.licensePath})`,
      `License: ${onig.license}`,
      "",
      onigLicense,
      "",
    ].join("\n"),
  ].concat(onigSourceSections, [wasiLibcNotices()]);

  const notices = sections.join("\n");
  mkdirSync(distDirectory, { recursive: true });
  writeFileSync(resolve(distDirectory, "THIRD_PARTY_NOTICES.txt"), notices);
  assert.ok(notices.includes(`## jq ${sourceLock.upstream.version}`));
  assert.ok(notices.includes(`## ${onig.name} ${onig.version}`));
  assert.ok(notices.includes("## wasi-libc / LICENSE"));
  return notices;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  generateJqNotices();
}
