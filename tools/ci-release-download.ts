import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, rename, rm, type FileHandle } from "node:fs/promises";
import { createWriteStream, type Stats } from "node:fs";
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

const HANDLE_READ_CHUNK_BYTES = 64 * 1024;
const KEY_LOCK_RETRY_MS = 10;
const KEY_LOCK_MAX_WAIT_MS = 10_000;
const STALE_LOCK_AGE_MS = 30_000;
const FS_ERROR_CODE = {
  ENOENT: "ENOENT",
  EEXIST: "EEXIST",
} as const;

function fsErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function handleResponse(handle: FileHandle): Response {
  let position = 0;
  let closed = false;
  const closeOnce = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.close();
  };
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = Buffer.allocUnsafe(HANDLE_READ_CHUNK_BYTES);
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
          if (bytesRead === 0) {
            await closeOnce();
            controller.close();
            return;
          }
          position += bytesRead;
          controller.enqueue(chunk.subarray(0, bytesRead));
        } catch (error) {
          await closeOnce();
          controller.error(error);
        }
      },
      async cancel() {
        await closeOnce();
      },
    }),
  );
}

export async function saveReleaseResponse(path: string, response: Response): Promise<void> {
  if (!response.body) throw new Error("Release download has no body");
  await pipeline(response.body, createWriteStream(path));
}

async function handleSha256(handle: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HANDLE_READ_CHUNK_BYTES);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex");
}

async function verifyStreamDigest(
  response: Response,
  expectedSha256: string,
  url: string,
): Promise<Response> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expectedSha256) {
    throw new Error(
      `Release download SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`,
    );
  }
  return new Response(bytes, { status: response.status, headers: response.headers });
}

async function tryBreakStaleLock(lockPath: string): Promise<void> {
  try {
    const info = await lstat(lockPath);
    if (Date.now() - info.mtimeMs > STALE_LOCK_AGE_MS) {
      await rm(lockPath, { force: true });
    }
  } catch (error) {
    if (fsErrorCode(error) !== FS_ERROR_CODE.ENOENT) throw error;
  }
}

async function withCacheKeyLock<T>(
  cacheDir: string,
  key: string,
  action: () => Promise<T>,
  sleepFn: (ms: number) => Promise<void> = setTimeout,
): Promise<T> {
  await mkdir(cacheDir, { recursive: true });
  const lockPath = join(cacheDir, `.${key}.lock`);
  const deadline = Date.now() + KEY_LOCK_MAX_WAIT_MS;
  for (;;) {
    try {
      const lock = await open(lockPath, "wx");
      await lock.close();
      break;
    } catch (error) {
      if (fsErrorCode(error) !== FS_ERROR_CODE.EEXIST) throw error;
      await tryBreakStaleLock(lockPath);
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for release cache lock: ${lockPath}`);
      }
      await sleepFn(KEY_LOCK_RETRY_MS);
    }
  }
  try {
    return await action();
  } finally {
    await rm(lockPath, { force: true });
  }
}

async function evictStaleCacheEntry(
  cacheDir: string,
  key: string,
  path: string,
  staleStat: Stats,
  sleepFn?: (ms: number) => Promise<void>,
): Promise<void> {
  await withCacheKeyLock(
    cacheDir,
    key,
    async () => {
      try {
        const current = await lstat(path);
        if (current.ino === staleStat.ino && current.dev === staleStat.dev) {
          await rm(path, { force: true });
        }
      } catch (error) {
        if (fsErrorCode(error) !== FS_ERROR_CODE.ENOENT) throw error;
      }
    },
    sleepFn,
  );
}

async function readCachedRelease(
  cacheDir: string,
  key: string,
  path: string,
  url: string,
  expectedSha256: string | undefined,
  sleepFn?: (ms: number) => Promise<void>,
): Promise<Response | undefined> {
  let openHandle: FileHandle | undefined;
  try {
    openHandle = await open(path, "r");
  } catch (error) {
    if (fsErrorCode(error) === FS_ERROR_CODE.ENOENT) return undefined;
    throw error;
  }
  try {
    if (!expectedSha256 || (await handleSha256(openHandle)) === expectedSha256) {
      const verified = openHandle;
      openHandle = undefined;
      console.error(`GitHub release cache hit: ${url}`);
      return handleResponse(verified);
    }
    const staleStat = await openHandle.stat();
    await openHandle.close();
    openHandle = undefined;
    await evictStaleCacheEntry(cacheDir, key, path, staleStat, sleepFn);
    console.error(`GitHub release cache digest mismatch; refreshing: ${url}`);
    return undefined;
  } catch (error) {
    if (openHandle) await openHandle.close();
    throw error;
  }
}

async function stageAndPublishRelease(
  cacheDir: string,
  key: string,
  path: string,
  url: string,
  response: Response,
  selected: Options,
): Promise<Response> {
  await mkdir(cacheDir, { recursive: true });
  const stage = await mkdtemp(join(cacheDir, ".download-"));
  let handle: FileHandle | undefined;
  try {
    const stagedAsset = join(stage, "asset");
    await saveReleaseResponse(stagedAsset, response);
    handle = await open(stagedAsset, "r");
    if (selected.expectedSha256) {
      const actual = await handleSha256(handle);
      if (actual !== selected.expectedSha256) {
        throw new Error(
          `Release download SHA-256 mismatch for ${url}: expected ${selected.expectedSha256}, got ${actual}`,
        );
      }
    }
    await withCacheKeyLock(cacheDir, key, () => rename(stagedAsset, path), selected.sleep);
    const verified = handle;
    handle = undefined;
    console.error(
      `GitHub release ${selected.token ? "authenticated API" : "public"} download: ${url}`,
    );
    return handleResponse(verified);
  } finally {
    if (handle) await handle.close();
    await rm(stage, { recursive: true, force: true });
  }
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
  const key = releaseCacheKey(url);
  const path = selected.cache ? join(selected.cache, key) : undefined;
  const cached =
    selected.cache && path
      ? await readCachedRelease(selected.cache, key, path, url, selected.expectedSha256, selected.sleep)
      : undefined;
  if (cached) return cached;
  if (process.env.GITHUB_ACTIONS === "true" && !selected.token)
    throw new Error("CI GitHub release downloads require GITHUB_TOKEN");
  const response = await authenticatedRelease(url, selected);
  if (!response.ok) return response;
  if (!selected.cache || !path) {
    return selected.expectedSha256
      ? verifyStreamDigest(response, selected.expectedSha256, url)
      : response;
  }
  return stageAndPublishRelease(selected.cache, key, path, url, response, selected);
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
