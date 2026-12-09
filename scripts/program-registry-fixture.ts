/**
 * Live delivery fixture for a published registry release (registry-hosting-ops section 5).
 *
 * Reads the public custom domain the way a browser consumer does, with an `Origin`. Every
 * immutable object is read cold, warm (until an edge HIT) and with HEAD, and each read must have
 * the exact status, bytes, media type, immutable policy and one CORS/CORP header set. Archives
 * must arrive without a Content-Encoding; JSON and text may be compressed on the wire and are
 * hashed after decoding. 304s and 404s carry the public headers, 404s are never stored, and
 * paths outside the release prefix bypass the cache. `--probe-publish` proves a key that was a
 * 404 becomes readable right after publication and that a second, different upload is refused.
 * `--consumer ENGINE` runs the installed-closure qualification in a cross-origin-isolated page.
 *
 * Prints a JSON report of every observation. Exits non-zero on the first failed requirement.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { releaseSums, type ReleaseManifest } from "./program-release.ts";
import {
  browserEngines,
  qualifyConsumer,
  type BrowserEngine,
} from "./program-registry-consumer.ts";
import { CloudflareApi, zoneId } from "./program-registry-hosting.ts";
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
/** `first` reports its own cf-cache-status: a MISS there is the observed cold read. */
const readKind = { first: "first", warm: "warm", head: "head" } as const;

export interface Observation {
  readonly url: string;
  readonly method: string;
  readonly read?: string;
  readonly status: number;
  readonly sha256: string;
  readonly bytes: number;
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

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Fetch decodes any Content-Encoding, so `sha256` is always over the bytes a consumer sees. */
async function observe(
  url: string,
  init: { method?: string; headers?: Record<string, string> } = {},
) {
  const method = init.method ?? "GET";
  const response = await fetch(url, {
    method,
    headers: { origin: fixtureOrigin, "accept-encoding": "gzip, br", ...init.headers },
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const body = new Uint8Array(await response.arrayBuffer());
  const headers = Object.fromEntries(
    reportedHeaders.map((name) => [name, response.headers.get(name)]),
  );
  const observation = {
    url,
    method,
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

function assertImmutable(seen: Observation, expected: Expected): void {
  const label = `${expected.url} (${seen.read})`;
  assert.equal(seen.status, httpStatus.ok, `${label}: status`);
  assert.equal(seen.headers["content-type"], expected.contentType, `${label}: type`);
  assert.equal(seen.headers["cache-control"], immutableCacheControl, `${label}: cache`);
  assertPublicHeaders(seen);
  if (expected.contentType === mediaType.archive) {
    assert.equal(seen.headers["content-encoding"], null, `${label}: archive content-encoding`);
  }
  if (seen.method === "HEAD") return;
  assert.equal(seen.sha256, expected.sha256, `${label}: digest`);
  if (expected.bytes !== undefined) assert.equal(seen.bytes, expected.bytes, `${label}: size`);
}

/** Cold, warm until an edge HIT (unless over the cache ceiling), and HEAD, all fully checked. */
async function immutable(expected: Expected, report: Observation[]): Promise<Uint8Array> {
  const cold = await observe(expected.url);
  const coldSeen = { ...cold.observation, read: readKind.first };
  report.push(coldSeen);
  assertImmutable(coldSeen, expected);
  const head = await observe(expected.url, { method: "HEAD" });
  const headSeen = { ...head.observation, read: readKind.head };
  report.push(headSeen);
  assertImmutable(headSeen, expected);
  if (coldSeen.bytes > cacheableBytes) return cold.body;
  for (let attempt = 1; attempt <= warmAttempts; attempt += 1) {
    const warm = await observe(expected.url);
    const warmSeen = { ...warm.observation, read: readKind.warm };
    report.push(warmSeen);
    assertImmutable(warmSeen, expected);
    if (warmSeen.headers["cf-cache-status"] === cacheStatus.hit) return cold.body;
  }
  throw new Error(`${expected.url}: never served from the edge cache`);
}

async function notModified(url: string, etag: string | null, report: Observation[]) {
  assert.ok(etag, `${url}: no ETag`);
  const { observation } = await observe(url, { headers: { "if-none-match": etag } });
  report.push(observation);
  assert.equal(observation.status, httpStatus.notModified, `${url}: conditional status`);
  assertPublicHeaders(observation);
  assert.equal(observation.headers["cache-control"], immutableCacheControl, `${url}: 304 cache`);
}

/** A miss stays a readable, unstored 404 with a diagnostic body on repeated reads. */
async function missing(url: string, report: Observation[]): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { observation } = await observe(url);
    report.push(observation);
    assert.equal(observation.status, httpStatus.notFound, `${url}: missing status`);
    assert.ok(observation.bytes > 0, `${url}: 404 has no diagnostic body`);
    assert.equal(observation.headers["cache-control"], errorCacheControl, `${url}: error cache`);
    assert.notEqual(observation.headers["cf-cache-status"], cacheStatus.hit, `${url}: cached 404`);
    assertPublicHeaders(observation);
  }
}

/**
 * 404 → create-only PUT → 200 at one fresh immutable key, then a different-body PUT must be
 * refused and the origin must keep the first bytes. Cleanup deletes the probe and purges it.
 */
async function probePublication(report: Observation[]): Promise<void> {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  assert.ok(token, "--probe-publish purges its probe; set CLOUDFLARE_API_TOKEN");
  const releaseId = `qualification-${randomUUID()}`;
  const filename = "probe.json";
  const key = releaseKey(releaseId, filename);
  const url = `${registryOrigin}/${key}`;
  await missing(url, report);
  const origin = new RegistryOrigin(originApiFromEnv());
  const probe = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    return { key, filename, bytes, sha256: sha256(bytes), contentType: mediaType.json };
  };
  const first = probe(`${JSON.stringify({ probe: releaseId })}\n`);
  try {
    assert.equal(await uploadOnce(origin, first), uploadOutcome.created, `${key}: probe existed`);
    await immutable({ url, sha256: first.sha256, contentType: mediaType.json }, report);
    const second = probe(`${JSON.stringify({ probe: releaseId, different: true })}\n`);
    await assert.rejects(uploadOnce(origin, second), /already exists with different bytes/);
    const kept = await origin.get(key);
    assert.equal(sha256(kept.bytes), first.sha256, `${key}: origin lost the first bytes`);
  } finally {
    await origin.delete(key);
    const api = new CloudflareApi(token);
    await api.call("POST", `/zones/${await zoneId(api)}/purge_cache`, { files: [url] });
  }
}

export interface FixtureOptions {
  readonly releaseId: string;
  /** The trusted pin from the publisher receipt; the fixture never derives it from the network. */
  readonly catalogSha256: string;
  readonly probePublish?: boolean;
  readonly consumer?: BrowserEngine;
}

export async function runFixture(options: FixtureOptions) {
  const base = `${programReleaseOrigin}/${options.releaseId}`;
  const report: Observation[] = [];
  const catalogUrl = `${base}/${releaseFiles.catalog}`;
  const catalogSha = options.catalogSha256;
  assert.match(catalogSha, /^[a-f0-9]{64}$/, "Pin the catalog with --catalog-sha256");
  const json = (url: string) => ({ url, sha256: catalogSha, contentType: mediaType.json });
  const catalog = await immutable(json(catalogUrl), report);
  await immutable(json(`${base}/${releaseFiles.manifest}`), report);
  const manifest = JSON.parse(new TextDecoder().decode(catalog)) as ReleaseManifest;
  assert.equal(manifest.schema, "waffle-program-release/3", "Catalog schema");
  assert.equal(manifest.assetBase, base, "Catalog asset base");
  const contentType = mediaType.archive;
  for (const pkg of manifest.packages) {
    await immutable({ url: pkg.url, sha256: pkg.sha256, bytes: pkg.bytes, contentType }, report);
    const source = pkg.correspondingSource;
    await immutable({ url: source.url, sha256: source.sha256, contentType }, report);
  }
  const { sums, sourceSums } = releaseSums(manifest);
  for (const [name, text] of [
    [releaseFiles.sums, sums],
    [releaseFiles.sourceSums, sourceSums],
  ] as const) {
    await immutable(
      { url: `${base}/${name}`, sha256: sha256(text), contentType: mediaTypeFor(name) },
      report,
    );
  }
  const etag = report.find((seen) => seen.url === catalogUrl)?.headers.etag ?? null;
  await notModified(catalogUrl, etag, report);
  await missing(`${base}/missing-${randomUUID()}.tgz`, report);
  await missing(`${registryOrigin}/v1/missing-${randomUUID()}`, report);
  if (options.probePublish) await probePublication(report);
  const consumer = options.consumer
    ? await qualifyConsumer(manifest, catalogUrl, catalogSha, options.consumer)
    : undefined;
  return { base, catalogSha256: catalogSha, consumer, observations: report };
}

const usage = `Usage: bun scripts/program-registry-fixture.ts RELEASE_ID --catalog-sha256 HEX \\
  [--probe-publish] [--consumer ${browserEngines.join("|")}]`;

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "catalog-sha256": { type: "string" },
      "probe-publish": { type: "boolean", default: false },
      consumer: { type: "string" },
    },
  });
  const releaseId = positionals[0];
  const catalogSha256 = values["catalog-sha256"];
  assert.ok(releaseId && catalogSha256 && positionals.length === 1, usage);
  const consumer = values.consumer as BrowserEngine | undefined;
  assert.ok(consumer === undefined || browserEngines.includes(consumer), usage);
  const result = await runFixture({
    releaseId,
    catalogSha256,
    probePublish: values["probe-publish"],
    consumer,
  });
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) await main(process.argv.slice(2));
