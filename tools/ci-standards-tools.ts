import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { releaseDownload, saveReleaseResponse } from "./ci-release-download.ts";

interface StandardsNativeTool {
  readonly name: string;
  readonly version: string;
  readonly platform: string;
  readonly url: string;
  readonly bin: string;
  readonly sha256: string;
}

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const standardsBin = join(repoRoot, "node_modules", ".bin", "standards");

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseNativeTool(entry: unknown): StandardsNativeTool {
  if (!isRecord(entry)) throw new Error("Invalid standards native tool entry");
  const { name, version, platform, url, bin, sha256 } = entry;
  if (
    typeof name !== "string" ||
    typeof version !== "string" ||
    typeof platform !== "string" ||
    typeof url !== "string" ||
    typeof bin !== "string" ||
    typeof sha256 !== "string"
  ) {
    throw new Error("Incomplete standards native tool manifest entry");
  }
  return { name, version, platform, url, bin, sha256 };
}

function loadManifestTools(): StandardsNativeTool[] {
  const output = execFileSync(standardsBin, ["tools", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const parsed: unknown = JSON.parse(output);
  if (!isRecord(parsed) || !Array.isArray(parsed.tools)) {
    throw new Error("Unexpected standards tools --json payload");
  }
  return parsed.tools.map(parseNativeTool);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function standardsCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CACHE_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".cache");
  return join(base, "standards");
}

async function provisionTool(tool: StandardsNativeTool, cacheDir: string): Promise<void> {
  const destination = join(cacheDir, basename(tool.url));
  if (existsSync(destination)) {
    const existingDigest = sha256Hex(readFileSync(destination));
    if (existingDigest === tool.sha256) {
      console.error(`Standards tool cache hit: ${tool.name} ${tool.version} (${destination})`);
      return;
    }
  }
  const response = await releaseDownload(tool.url);
  if (!response.ok) {
    throw new Error(`Standards tool download failed: HTTP ${response.status} ${tool.url}`);
  }
  await mkdir(cacheDir, { recursive: true });
  const stageDir = await mkdtemp(join(cacheDir, ".stage-"));
  const staged = join(stageDir, basename(tool.url));
  try {
    await saveReleaseResponse(staged, response);
    const digest = sha256Hex(await readFile(staged));
    if (digest !== tool.sha256) {
      throw new Error(
        `Standards tool checksum mismatch for ${tool.name} ${tool.version}: got ${digest}, expected ${tool.sha256}`,
      );
    }
    await rename(staged, destination);
    console.error(`Provisioned standards tool: ${tool.name} ${tool.version} (${destination})`);
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

export async function provisionStandardsTools(names: readonly string[]): Promise<void> {
  if (names.length === 0) {
    throw new Error("Usage: ci-standards-tools.ts <tool-name> [tool-name...]");
  }
  const platform = `${process.platform}-${process.arch}`;
  const manifest = loadManifestTools();
  const cacheDir = standardsCacheDir();
  for (const name of names) {
    const tool = manifest.find((entry) => entry.name === name && entry.platform === platform);
    if (!tool) {
      throw new Error(`No pinned standards tool "${name}" for platform ${platform}`);
    }
    await provisionTool(tool, cacheDir);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await provisionStandardsTools(process.argv.slice(2));
}
