/**
 * Live delivery fixture for a published registry release (registry-hosting-ops section 5).
 *
 * Reads the public custom domain the way a browser consumer does: CORS-mode GETs with an
 * `Origin`, cold then warm, checking status, exact bytes and digests, media type, immutable
 * caching, one public CORS/CORP header set, no transparent archive decoding, readable 404s and
 * 304s that are never stored, and cache bypass outside the release prefix. `--probe-publish`
 * also proves a missing key becomes readable right after publication (needs R2 credentials).
 * `--browser ENGINE` fetches the catalog from a cross-origin-isolated page in Playwright.
 *
 * Prints a JSON report of every observation. Exits non-zero on the first failed requirement.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { formatSourceSums } from "../tools/program-source-archive.ts";
import type { ReleaseManifest } from "./program-release.ts";
import {
  errorCacheControl,
  immutableCacheControl,
  mediaType,
  mediaTypeFor,
  programReleaseOrigin,
  registryOrigin,
  releaseFiles,
  releaseKey,
} from "./program-registry.ts";
import {
  RegistryOrigin,
  originApiFromEnv,
  uploadOnce,
  uploadOutcome,
} from "./publish-program-registry.ts";

const fixtureOrigin = "https://fixture.invalid";
const requestTimeoutMs = 300_000;
const warmAttempts = 4;
/** The plan's per-object cache ceiling (Free/Pro/Business); larger objects are origin-only. */
const cacheableBytes = 512 * 1024 * 1024;

export const cacheStatus = { hit: "HIT" } as const;
const httpStatus = { ok: 200, notModified: 304, notFound: 404 } as const;

export interface Observation {
  readonly url: string;
  readonly status: number;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly headers: Record<string, string | null>;
}

const reportedHeaders = [
  "content-type",
  "content-length",
  "content-encoding",
  "cache-control",
  "access-control-allow-origin",
  "cross-origin-resource-policy",
  "cf-cache-status",
  "etag",
  "age",
] as const;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function observe(url: string, extra: Record<string, string> = {}) {
  const response = await fetch(url, {
    headers: { origin: fixtureOrigin, "accept-encoding": "gzip, br", ...extra },
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const body = new Uint8Array(await response.arrayBuffer());
  const headers = Object.fromEntries(
    reportedHeaders.map((name) => [name, response.headers.get(name)]),
  );
  const observation: Observation = {
    url,
    status: response.status,
    sha256: sha256(body),
    bytes: body.byteLength,
    headers,
  };
  return { observation, body };
}

/** Fetch joins duplicate headers with ", ", so an exact value also proves there is one. */
function assertPublicHeaders(seen: Observation): void {
  assert.equal(seen.headers["access-control-allow-origin"], "*", `${seen.url}: ACAO`);
  assert.equal(seen.headers["cross-origin-resource-policy"], "cross-origin", `${seen.url}: CORP`);
}

interface Expected {
  readonly url: string;
  readonly sha256: string;
  readonly bytes?: number;
  readonly contentType: string;
}

/** Cold then warm GET; the warm read must be an edge hit unless the object exceeds the limit. */
async function immutable(expected: Expected, report: Observation[]): Promise<Uint8Array> {
  const cold = await observe(expected.url);
  report.push(cold.observation);
  const seen = cold.observation;
  assert.equal(seen.status, httpStatus.ok, `${expected.url}: status`);
  assert.equal(seen.sha256, expected.sha256, `${expected.url}: digest`);
  if (expected.bytes !== undefined)
    assert.equal(seen.bytes, expected.bytes, `${expected.url}: size`);
  assert.equal(seen.headers["content-type"], expected.contentType, `${expected.url}: type`);
  assert.equal(seen.headers["content-encoding"], null, `${expected.url}: content-encoding`);
  assert.equal(seen.headers["cache-control"], immutableCacheControl, `${expected.url}: cache`);
  assertPublicHeaders(seen);
  if ((seen.bytes ?? 0) > cacheableBytes) return cold.body;
  for (let attempt = 1; attempt <= warmAttempts; attempt += 1) {
    const warm = await observe(expected.url);
    report.push(warm.observation);
    assert.equal(warm.observation.sha256, expected.sha256, `${expected.url}: warm digest`);
    if (warm.observation.headers["cf-cache-status"] === cacheStatus.hit) return cold.body;
  }
  throw new Error(`${expected.url}: never served from the edge cache`);
}

async function notModified(url: string, etag: string | null, report: Observation[]) {
  assert.ok(etag, `${url}: no ETag`);
  const { observation } = await observe(url, { "if-none-match": etag });
  report.push(observation);
  assert.equal(observation.status, httpStatus.notModified, `${url}: conditional status`);
  assertPublicHeaders(observation);
  assert.equal(observation.headers["cache-control"], immutableCacheControl, `${url}: 304 cache`);
}

/** A miss stays a readable, unstored 404 on repeated reads. */
async function missing(url: string, report: Observation[]): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { observation } = await observe(url);
    report.push(observation);
    assert.equal(observation.status, httpStatus.notFound, `${url}: missing status`);
    assert.equal(observation.headers["cache-control"], errorCacheControl, `${url}: error cache`);
    assert.notEqual(observation.headers["cf-cache-status"], cacheStatus.hit, `${url}: cached 404`);
    assertPublicHeaders(observation);
  }
}

/** Publishes a probe at a fresh immutable key after reading its 404, then removes it. */
async function probePublication(report: Observation[]): Promise<void> {
  const releaseId = `qualification-${randomUUID()}`;
  const key = releaseKey(releaseId, "probe.json");
  const url = `${registryOrigin}/${key}`;
  await missing(url, report);
  const bytes = new TextEncoder().encode(`${JSON.stringify({ probe: releaseId })}\n`);
  const origin = new RegistryOrigin(originApiFromEnv());
  const contentType = mediaType.json;
  const object = { key, filename: "probe.json", bytes, sha256: sha256(bytes), contentType };
  try {
    assert.equal(await uploadOnce(origin, object), uploadOutcome.created, `${key}: probe existed`);
    await immutable({ url, sha256: object.sha256, contentType: mediaType.json }, report);
  } finally {
    await origin.delete(key);
  }
}

async function browserCatalog(engine: string, catalogUrl: string, expectedSha: string) {
  const playwright = await import("playwright");
  const launcher = playwright[engine as "chromium" | "firefox" | "webkit"];
  assert.ok(launcher, `Unknown browser engine: ${engine}`);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response("<!doctype html><title>registry fixture</title>", {
        headers: {
          "content-type": "text/html",
          "cross-origin-opener-policy": "same-origin",
          "cross-origin-embedder-policy": "require-corp",
        },
      }),
  });
  const browser = await launcher.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${server.port}/`);
    const result = await page.evaluate(async (url) => {
      const response = await fetch(url, { mode: "cors", credentials: "omit" });
      const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"));
      return {
        isolated: (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated,
        sharedMemory: typeof SharedArrayBuffer === "function",
        status: response.status,
        sha256: hex.join(""),
      };
    }, catalogUrl);
    assert.equal(result.isolated, true, "Fixture page is not cross-origin isolated");
    assert.equal(result.sharedMemory, true, "SharedArrayBuffer is unavailable");
    assert.equal(result.status, httpStatus.ok, "Browser catalog status");
    assert.equal(result.sha256, expectedSha, "Browser catalog digest");
    return { engine, version: browser.version(), ...result };
  } finally {
    await browser.close();
    server.stop(true);
  }
}

export interface FixtureOptions {
  readonly releaseId: string;
  /** The trusted pin from the publisher receipt; the fixture never derives it from the network. */
  readonly catalogSha256: string;
  readonly probePublish?: boolean;
  readonly browser?: string;
}

export async function runFixture(options: FixtureOptions) {
  const base = `${programReleaseOrigin}/${options.releaseId}`;
  const report: Observation[] = [];
  const catalogUrl = `${base}/${releaseFiles.catalog}`;
  const catalogSha = options.catalogSha256;
  assert.match(catalogSha, /^[a-f0-9]{64}$/, "Pin the catalog with --catalog-sha256");
  const catalogJson = { url: catalogUrl, sha256: catalogSha, contentType: mediaType.json };
  const catalog = await immutable(catalogJson, report);
  const manifestUrl = `${base}/${releaseFiles.manifest}`;
  await immutable({ url: manifestUrl, sha256: catalogSha, contentType: mediaType.json }, report);
  const manifest = JSON.parse(new TextDecoder().decode(catalog)) as ReleaseManifest;
  assert.equal(manifest.schema, "waffle-program-release/3", "Catalog schema");
  assert.equal(manifest.assetBase, base, "Catalog asset base");
  for (const pkg of manifest.packages) {
    const contentType = mediaType.archive;
    await immutable({ url: pkg.url, sha256: pkg.sha256, bytes: pkg.bytes, contentType }, report);
    const source = pkg.correspondingSource;
    await immutable(
      { url: source.url, sha256: source.sha256, contentType: mediaType.archive },
      report,
    );
  }
  const sums = new Map<string, string>([
    [releaseFiles.sums, formatSourceSums(manifest.packages)],
    [
      releaseFiles.sourceSums,
      formatSourceSums(manifest.packages.map((pkg) => pkg.correspondingSource)),
    ],
  ]);
  for (const [name, text] of sums) {
    const expected = sha256(new TextEncoder().encode(text));
    await immutable(
      { url: `${base}/${name}`, sha256: expected, contentType: mediaTypeFor(name) },
      report,
    );
  }
  const etag = report.find((seen) => seen.url === catalogUrl)?.headers.etag ?? null;
  await notModified(catalogUrl, etag, report);
  await missing(`${base}/missing-${randomUUID()}.tgz`, report);
  await missing(`${registryOrigin}/v1/missing-${randomUUID()}`, report);
  if (options.probePublish) await probePublication(report);
  const browser = options.browser
    ? await browserCatalog(options.browser, catalogUrl, catalogSha)
    : undefined;
  return { base, catalogSha256: catalogSha, browser, observations: report };
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "catalog-sha256": { type: "string" },
      "probe-publish": { type: "boolean", default: false },
      browser: { type: "string" },
    },
  });
  const releaseId = positionals[0];
  const catalogSha256 = values["catalog-sha256"];
  assert.ok(
    releaseId && catalogSha256 && positionals.length === 1,
    "Usage: bun scripts/program-registry-fixture.ts RELEASE_ID --catalog-sha256 HEX [--probe-publish] [--browser chromium|firefox|webkit]",
  );
  const result = await runFixture({
    releaseId,
    catalogSha256,
    probePublish: values["probe-publish"],
    browser: values.browser,
  });
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) await main(process.argv.slice(2));
