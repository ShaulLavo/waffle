import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import lock from "../sources.lock.json" with { type: "json" };

const packageRoot = resolve(import.meta.dirname, "..");

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function readVerifiedLicense(relativePath: string, expectedSha256: string): string {
  const bytes = readFileSync(resolve(packageRoot, relativePath));
  assert.equal(sha256(bytes), expectedSha256, `License checksum mismatch: ${relativePath}`);
  return bytes.toString("utf8");
}

function readWasiLibcNotices(): string[] {
  const metadataPath = resolve(packageRoot, lock.wasiLibc.metadataPath);
  const metadata: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
  assert.ok(
    metadata &&
      typeof metadata === "object" &&
      "revision" in metadata &&
      metadata.revision === lock.wasiLibc.revision &&
      "files" in metadata &&
      metadata.files &&
      typeof metadata.files === "object",
    "Invalid wasi-libc license metadata",
  );
  return Object.entries(metadata.files).map(([name, value]: [string, unknown]) => {
    assert.ok(value && typeof value === "object" && "sha256" in value);
    assert.equal(typeof value.sha256, "string", `Invalid wasi-libc hash for ${name}`);
    const bytes = readFileSync(resolve(packageRoot, "licenses", name));
    assert.equal(sha256(bytes), value.sha256, name);
    return `## wasi-libc / ${name}\n\n${bytes.toString("utf8")}\n`;
  });
}

export function generateNotices(): string {
  const libarchiveLicense = readVerifiedLicense(
    lock.upstream.libarchive.licensePath,
    lock.upstream.libarchive.licenseSha256,
  );
  const zlibLicense = readVerifiedLicense(
    lock.upstream.zlib.licensePath,
    lock.upstream.zlib.licenseSha256,
  );
  const libarchiveSections = lock.upstream.libarchive.sourceNotices.map((notice) => {
    const text = readVerifiedLicense(notice.licensePath, notice.sha256);
    return `## libarchive / ${notice.sourcePath}\n\n${text}\n`;
  });
  const libcSections = readWasiLibcNotices();

  const branches = Object.entries(lock.upstream.libarchive.selectedLicenseBranches)
    .map(([file, choice]) => `- ${file}: ${choice}`)
    .join("\n");

  const sections = [
    `# Third-party notices\n\nSPDX closure: ${lock.spdxClosure}\n`,
    `## ${lock.upstream.libarchive.name} ${lock.upstream.libarchive.version}\n\n` +
      `Source: ${lock.upstream.libarchive.archive}\n` +
      `Archive SHA-256: ${lock.upstream.libarchive.archiveSha256}\n` +
      `SPDX: ${lock.upstream.libarchive.spdx}\n` +
      `Selected license branches:\n${branches}\n\n` +
      `${libarchiveLicense}\n`,
    `## ${lock.upstream.zlib.name} ${lock.upstream.zlib.version}\n\n` +
      `Source: ${lock.upstream.zlib.archive}\n` +
      `Archive SHA-256: ${lock.upstream.zlib.archiveSha256}\n` +
      `SPDX: ${lock.upstream.zlib.spdx}\n\n` +
      `${zlibLicense}\n`,
  ].concat(libarchiveSections, libcSections);

  const notices = sections.join("\n");
  mkdirSync(resolve(packageRoot, "dist"), { recursive: true });
  writeFileSync(resolve(packageRoot, "dist/THIRD_PARTY_NOTICES.txt"), notices);
  return notices;
}

export function writeSourceMarker(): void {
  mkdirSync(resolve(packageRoot, "dist"), { recursive: true });
  copyFileSync(resolve(packageRoot, "sources.lock.json"), resolve(packageRoot, "dist/tar.source.json"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  generateNotices();
  writeSourceMarker();
}
