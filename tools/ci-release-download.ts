import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, access } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

type Options = {
  token?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  cache?: string;
  expectedSha256?: string;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  sleep?: (milliseconds: number) => Promise<void>;
};

export const releaseCacheKey = (url: string): string =>
  createHash("sha256").update(url).digest("hex");
const releasePattern =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/download\/([^/?#]+)\/([^/?#]+)$/;
const retryable = new Set([408, 429, 500, 502, 503, 504]);

async function request(url: string, accept: string, options: Options): Promise<Response> {
  const download = options.fetch ?? fetch;
  const sleep = options.sleep ?? setTimeout;
  const target = new URL(url);
  const headers = new Headers({ Accept: accept });
  if (target.origin === "https://api.github.com" && options.token)
    headers.set("Authorization", `Bearer ${options.token}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    let response: Response;
    try {
      response = await download(url, { headers, redirect: "manual", signal: options.signal });
    } catch {
      if (options.signal?.aborted || attempt === 2)
        throw new Error("GitHub release request failed");
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (!retryable.has(response.status) || attempt === 2) return response;
    await response.body?.cancel();
    await sleep(1000 * (attempt + 1));
  }
  throw new Error("Unreachable release retry state");
}

function redirectTarget(location: string, from: string): string {
  const target = new URL(location, from);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    ![
      "api.github.com",
      "release-assets.githubusercontent.com",
      "objects.githubusercontent.com",
    ].includes(target.hostname)
  )
    throw new Error("Unsupported GitHub release redirect");
  return target.href;
}

async function assetResponse(url: string, accept: string, options: Options): Promise<Response> {
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await request(url, accept, options);
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirects === 3) throw new Error("Invalid GitHub release redirect");
    url = redirectTarget(location, url);
  }
  throw new Error("Unreachable release redirect state");
}

function findAsset(value: unknown, name: string): string {
  if (!value || typeof value !== "object" || !("assets" in value) || !Array.isArray(value.assets))
    throw new Error("Invalid GitHub release metadata");
  const asset: unknown = value.assets.find(
    (entry: unknown) =>
      entry && typeof entry === "object" && "name" in entry && entry.name === name,
  );
  if (
    !asset ||
    typeof asset !== "object" ||
    !("url" in asset) ||
    typeof asset.url !== "string" ||
    !/^https:\/\/api\.github\.com\/repos\/[\w.-]+\/[\w.-]+\/releases\/assets\/\d+$/.test(asset.url)
  )
    throw new Error(`Missing GitHub release asset: ${name}`);
  return asset.url;
}

async function authenticatedRelease(url: string, options: Options): Promise<Response> {
  const match = releasePattern.exec(url);
  if (!match || !options.token) return (options.fetch ?? fetch)(url, { signal: options.signal });
  const [, owner, repository, tag, name] = match;
  const metadata = await assetResponse(
    `https://api.github.com/repos/${owner}/${repository}/releases/tags/${tag}`,
    "application/vnd.github+json",
    options,
  );
  if (!metadata.ok)
    throw new Error(`GitHub release metadata failed: HTTP ${metadata.status} ${url}`);
  const asset = findAsset(await metadata.json(), decodeURIComponent(name!));
  const response = await assetResponse(asset, "application/octet-stream", options);
  if (!response.ok) throw new Error(`GitHub release asset failed: HTTP ${response.status} ${url}`);
  return response;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

async function pullFile(
  chunks: AsyncIterator<Uint8Array>,
  controller: ReadableStreamDefaultController<Uint8Array>,
): Promise<void> {
  try {
    const chunk = await chunks.next();
    if (chunk.done) return controller.close();
    controller.enqueue(chunk.value);
  } catch (error) {
    controller.error(error);
  }
}

function fileResponse(path: string): Response {
  const input = createReadStream(path);
  const chunks = input[Symbol.asyncIterator]();
  return new Response(
    new ReadableStream<Uint8Array>({
      pull: (controller) => pullFile(chunks, controller),
      cancel() {
        input.destroy();
      },
    }),
  );
}

export async function saveReleaseResponse(path: string, response: Response): Promise<void> {
  if (!response.body) throw new Error("Release download has no body");
  await pipeline(response.body, createWriteStream(path));
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  const input = createReadStream(path);
  for await (const chunk of input) hash.update(chunk as Uint8Array);
  return hash.digest("hex");
}

async function verifyExpectedSha256(path: string, expectedSha256: string, url: string): Promise<void> {
  const actual = await fileSha256(path);
  if (actual !== expectedSha256) {
    throw new Error(`Release download SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
}

async function verifyStreamDigest(response: Response, expectedSha256: string, url: string): Promise<Response> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expectedSha256) {
    throw new Error(`Release download SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
  return new Response(bytes, { status: response.status, headers: response.headers });
}

async function readCachedRelease(
  path: string,
  url: string,
  expectedSha256: string | undefined,
): Promise<Response | undefined> {
  if (!(await exists(path))) return undefined;
  if (!expectedSha256 || (await fileSha256(path)) === expectedSha256) {
    console.error(`GitHub release cache hit: ${url}`);
    return fileResponse(path);
  }
  await rm(path, { force: true });
  console.error(`GitHub release cache digest mismatch; refreshing: ${url}`);
  return undefined;
}

export async function releaseDownload(url: string, options: Options = {}): Promise<Response> {
  const selected = {
    token: process.env.GITHUB_ACTIONS === "true" ? process.env.GITHUB_TOKEN : undefined,
    cache: process.env.CI_RELEASE_CACHE,
    ...options,
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 180_000),
  };
  if (!releasePattern.test(url)) {
    const response = await (selected.fetch ?? fetch)(url, { signal: selected.signal });
    if (!response.ok || !selected.expectedSha256) return response;
    return verifyStreamDigest(response, selected.expectedSha256, url);
  }
  const path = selected.cache ? join(selected.cache, releaseCacheKey(url)) : undefined;
  const cached = path ? await readCachedRelease(path, url, selected.expectedSha256) : undefined;
  if (cached) return cached;
  if (process.env.GITHUB_ACTIONS === "true" && !selected.token)
    throw new Error("CI GitHub release downloads require GITHUB_TOKEN");
  const response = await authenticatedRelease(url, selected);
  if (!response.ok) return response;
  if (!path) {
    return selected.expectedSha256
      ? verifyStreamDigest(response, selected.expectedSha256, url)
      : response;
  }
  await mkdir(selected.cache!, { recursive: true });
  const stage = await mkdtemp(join(selected.cache!, ".download-"));
  try {
    const stagedAsset = join(stage, "asset");
    await saveReleaseResponse(stagedAsset, response);
    if (selected.expectedSha256) {
      await verifyExpectedSha256(stagedAsset, selected.expectedSha256, url);
    }
    await rename(stagedAsset, path);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  console.error(
    `GitHub release ${selected.token ? "authenticated API" : "public"} download: ${url}`,
  );
  return fileResponse(path);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, destination, timeout, expectedSha256] = process.argv.slice(2);
  if (!url || !destination)
    throw new Error("Usage: ci-release-download.ts URL DESTINATION [TIMEOUT_MS] [EXPECTED_SHA256]");
  const response = await releaseDownload(url, {
    ...(timeout ? { timeoutMs: Number(timeout) } : {}),
    ...(expectedSha256 ? { expectedSha256 } : {}),
  });
  if (!response.ok) throw new Error(`Release download failed: HTTP ${response.status} ${url}`);
  await saveReleaseResponse(destination, response);
}
