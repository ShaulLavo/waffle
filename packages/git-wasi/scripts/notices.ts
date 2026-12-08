import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { wasiLibcNotices } from "../../../tools/program-notices.ts";
import lock from "../sources.lock.json" with { type: "json" };

const packageDir = resolve(import.meta.dirname, "..");

function digestHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function loadCheckedText(relativePath: string, expectedDigest: string): string {
  const bytes = readFileSync(resolve(packageDir, relativePath));
  assert.equal(digestHex(bytes), expectedDigest, `Checksum mismatch for ${relativePath}`);
  return bytes.toString("utf8");
}

function formatUpstreamBlock(
  entry: {
    readonly name: string;
    readonly version: string;
    readonly archive: string;
    readonly archiveSha256: string;
    readonly spdx: string;
    readonly licensePath: string;
    readonly licenseSha256: string;
  },
  extraLines: readonly string[] = [],
): string {
  const text = loadCheckedText(entry.licensePath, entry.licenseSha256);
  const metaLines = [
    `Source: ${entry.archive}`,
    `Archive SHA-256: ${entry.archiveSha256}`,
    `SPDX: ${entry.spdx}`,
  ].concat(extraLines);
  return `## ${entry.name} ${entry.version}\n\n${metaLines.join("\n")}\n\n${text}\n`;
}

export function emitGitWasiNotices(): string {
  const blocks = [
    `# Third-party notices\n\nSPDX closure: ${lock.spdxClosure}\n`,
    formatUpstreamBlock(lock.upstream.git, [`Commit: ${lock.upstream.git.commit}`]),
    formatUpstreamBlock(lock.upstream.zlib),
    wasiLibcNotices(),
  ];
  const output = blocks.join("\n");
  mkdirSync(resolve(packageDir, "dist"), { recursive: true });
  writeFileSync(resolve(packageDir, "dist/THIRD_PARTY_NOTICES.txt"), output);
  return output;
}

export function emitSourceLockCopy(): void {
  mkdirSync(resolve(packageDir, "dist"), { recursive: true });
  copyFileSync(
    resolve(packageDir, "sources.lock.json"),
    resolve(packageDir, "dist/git.source.json"),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  emitGitWasiNotices();
  emitSourceLockCopy();
}
