/**
 * Publishes a qualified static-origin program release to the registry bucket.
 *
 * Every object is write-once: an upload sends `If-None-Match: *`, an existing key with the same
 * bytes is an idempotent retry, and an existing key with different bytes stops publication.
 * Archives, sources and sums go first, then `program-release.json`, then its byte-identical
 * `catalog.json`, so the catalog never names a missing object. Every object is read back from
 * the origin API and checked for bytes, media type and Cache-Control.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { AwsClient } from "aws4fetch";

import { releaseSums, runtimeReleaseUrl, type ReleaseManifest } from "./program-release.ts";
import {
  catalogByteLimit,
  immutableCacheControl,
  mediaType,
  mediaTypeFor,
  programReleaseOrigin,
  registry,
  releaseFiles,
  releaseKey,
} from "./program-registry.ts";

const requestTimeoutMs = 300_000;
const httpStatus = { ok: 200, preconditionFailed: 412 } as const;

export const uploadOutcome = { created: "created", identical: "identical" } as const;
type UploadOutcome = (typeof uploadOutcome)[keyof typeof uploadOutcome];

export interface RegistryObject {
  readonly key: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly contentType: string;
}

export interface OriginApi {
  /** Bucket endpoint, such as `https://<account>.r2.cloudflarestorage.com/<bucket>`. */
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface PublishReceipt {
  readonly releaseId: string;
  readonly baseUrl: string;
  readonly catalogSha256: string;
  readonly objects: { key: string; sha256: string; bytes: number; outcome: UploadOutcome }[];
}

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function registryObject(releaseId: string, filename: string, bytes: Uint8Array): RegistryObject {
  return {
    key: releaseKey(releaseId, filename),
    filename,
    bytes,
    sha256: sha256(bytes),
    contentType: mediaTypeFor(filename),
  };
}

function readObject(assets: string, releaseId: string, filename: string): RegistryObject {
  return registryObject(
    releaseId,
    filename,
    new Uint8Array(readFileSync(resolve(assets, filename))),
  );
}

function assertDeclared(object: RegistryObject, sha: string, bytes?: number): void {
  assert.equal(object.sha256, sha, `${object.filename}: bytes differ from the release manifest`);
  if (bytes !== undefined) assert.equal(object.bytes.byteLength, bytes, `${object.filename}: size`);
}

/**
 * Plans the release's objects in publication order after checking the manifest names this
 * registry origin and every file on disk matches its manifest digest.
 */
export interface ReleasePlan {
  readonly releaseId: string;
  readonly runtime: ReleaseManifest["runtime"];
  readonly objects: readonly RegistryObject[];
}

export function planRelease(assets: string): ReleasePlan {
  const manifestBytes = new Uint8Array(readFileSync(resolve(assets, releaseFiles.manifest)));
  assert.ok(
    manifestBytes.byteLength <= catalogByteLimit,
    "Catalog exceeds the consumer read bound",
  );
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as ReleaseManifest;
  assert.equal(manifest.schema, "waffle-program-release/3", "Unsupported release manifest schema");
  assert.equal(manifest.operation, "release", "Only qualified releases are published");
  assert.equal(manifest.dirty, false, "Refusing a dirty release");
  assert.equal(manifest.tagState, "tagged", "Refusing an untagged candidate release");
  assert.equal(manifest.licenseGate?.verified, true, "Refusing a release without its license gate");
  assert.equal(
    manifest.runtime.input?.kind,
    "published-release",
    "Runtime is not a published release",
  );
  assert.equal(manifest.runtime.url, runtimeReleaseUrl(manifest.runtime.version), "Runtime URL");
  const releaseId = manifest.tag;
  const base = `${programReleaseOrigin}/${releaseId}`;
  assert.equal(manifest.assetBase, base, `Release was not packed for ${base}`);
  const objects: RegistryObject[] = [];
  for (const pkg of manifest.packages) {
    assert.equal(pkg.url, `${base}/${pkg.filename}`, `${pkg.name}: archive URL`);
    const source = pkg.correspondingSource;
    assert.equal(source.url, `${base}/${source.filename}`, `${pkg.name}: source URL`);
    const archive = readObject(assets, releaseId, pkg.filename);
    assertDeclared(archive, pkg.sha256, pkg.bytes);
    const sourceArchive = readObject(assets, releaseId, source.filename);
    assertDeclared(sourceArchive, source.sha256);
    objects.push(archive, sourceArchive);
  }
  const expected = releaseSums(manifest);
  const sums = readObject(assets, releaseId, releaseFiles.sums);
  assertDeclared(sums, sha256(expected.sums));
  const sourceSums = readObject(assets, releaseId, releaseFiles.sourceSums);
  assertDeclared(sourceSums, sha256(expected.sourceSums));
  objects.push(sums, sourceSums);
  objects.push(registryObject(releaseId, releaseFiles.manifest, manifestBytes));
  objects.push(registryObject(releaseId, releaseFiles.catalog, manifestBytes));
  assert.equal(new Set(objects.map((object) => object.key)).size, objects.length, "Duplicate key");
  return { releaseId, runtime: manifest.runtime, objects };
}

/** Signed access to the bucket through R2's S3 API. */
export class RegistryOrigin {
  readonly #client: AwsClient;
  readonly #endpoint: string;

  constructor(api: OriginApi) {
    this.#client = new AwsClient({
      accessKeyId: api.accessKeyId,
      secretAccessKey: api.secretAccessKey,
      service: "s3",
      region: "auto",
    });
    this.#endpoint = api.endpoint.replace(/\/+$/, "");
  }

  request(key: string, init: RequestInit): Promise<Response> {
    const signal = AbortSignal.timeout(requestTimeoutMs);
    return this.#client.fetch(`${this.#endpoint}/${key}`, { ...init, signal });
  }

  async delete(key: string): Promise<void> {
    const response = await this.request(key, { method: "DELETE" });
    assert.ok(response.ok, `${key}: delete failed with HTTP ${response.status}`);
  }

  async get(key: string): Promise<{ response: Response; bytes: Uint8Array }> {
    const response = await this.request(key, { method: "GET" });
    return { response, bytes: new Uint8Array(await response.arrayBuffer()) };
  }
}

export async function uploadOnce(
  origin: RegistryOrigin,
  object: RegistryObject,
): Promise<UploadOutcome> {
  const response = await origin.request(object.key, {
    method: "PUT",
    body: object.bytes,
    headers: {
      "content-type": object.contentType,
      "cache-control": immutableCacheControl,
      "if-none-match": "*",
    },
  });
  if (response.status === httpStatus.ok) return uploadOutcome.created;
  const code = /<Code>([A-Za-z]+)<\/Code>/.exec(await response.text())?.[1] ?? "unknown";
  const detail = `${code}, request ${response.headers.get("x-amz-request-id") ?? "unknown"}`;
  assert.equal(
    response.status,
    httpStatus.preconditionFailed,
    `${object.key}: upload failed with HTTP ${response.status}: ${detail}`,
  );
  const existing = await origin.get(object.key);
  assert.equal(
    existing.response.status,
    httpStatus.ok,
    `${object.key}: existing object unreadable`,
  );
  assert.equal(
    sha256(existing.bytes),
    object.sha256,
    `${object.key} already exists with different bytes; publish a new release id`,
  );
  return uploadOutcome.identical;
}

/** Reads an object back as a consumer does. R2 compresses text and JSON on the wire when the
 * client accepts gzip, and fetch decodes it, so `sha256` covers the bytes consumers see. R2 never
 * compresses archives on the wire, so an archive's Content-Encoding can only be stored metadata,
 * which the registry contract forbids: archives are served as their own bytes. */
async function readBack(origin: RegistryOrigin, object: RegistryObject): Promise<void> {
  const { response, bytes } = await origin.get(object.key);
  assert.equal(response.status, httpStatus.ok, `${object.key}: readback HTTP ${response.status}`);
  assert.equal(sha256(bytes), object.sha256, `${object.key}: readback bytes differ`);
  assert.equal(response.headers.get("content-type"), object.contentType, `${object.key}: type`);
  assert.equal(
    response.headers.get("cache-control"),
    immutableCacheControl,
    `${object.key}: cache`,
  );
  if (object.contentType !== mediaType.archive) return;
  assert.equal(response.headers.get("content-encoding"), null, `${object.key}: content-encoding`);
}

/** The catalog's runtime must already be public on npm with exactly the recorded bytes. */
async function assertPublishedRuntime(runtime: ReleasePlan["runtime"], fetchImpl: typeof fetch) {
  const response = await fetchImpl(runtime.url, { signal: AbortSignal.timeout(requestTimeoutMs) });
  assert.equal(response.status, httpStatus.ok, `Runtime is not published at ${runtime.url}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(bytes.byteLength, runtime.bytes, "Published runtime size differs from the catalog");
  assert.equal(sha256(bytes), runtime.sha256, "Published runtime bytes differ from the catalog");
}

export async function publishRelease(
  assets: string,
  api: OriginApi,
  fetchImpl: typeof fetch = fetch,
): Promise<PublishReceipt> {
  const { releaseId, runtime, objects } = planRelease(assets);
  await assertPublishedRuntime(runtime, fetchImpl);
  const origin = new RegistryOrigin(api);
  const published: PublishReceipt["objects"] = [];
  for (const object of objects) {
    const outcome = await uploadOnce(origin, object);
    await readBack(origin, object);
    published.push({
      key: object.key,
      sha256: object.sha256,
      bytes: object.bytes.byteLength,
      outcome,
    });
  }
  const catalog = objects.at(-1);
  assert.ok(catalog?.filename === releaseFiles.catalog, "Catalog must be published last");
  return {
    releaseId,
    baseUrl: `${programReleaseOrigin}/${releaseId}`,
    catalogSha256: catalog.sha256,
    objects: published,
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  assert.ok(value, `Set ${name} in the environment`);
  return value;
}

export function originApiFromEnv(): OriginApi {
  const accountId = requiredEnv("R2_ACCOUNT_ID");
  return {
    endpoint: `https://${accountId}.r2.cloudflarestorage.com/${registry.bucket}`,
    accessKeyId: requiredEnv("R2_ACCESS_KEY_ID"),
    secretAccessKey: requiredEnv("R2_SECRET_ACCESS_KEY"),
  };
}

const usage = `Usage: bun scripts/publish-program-registry.ts ASSETS_DIR [--dry-run]
  ASSETS_DIR is the OUT/assets directory of a program-release.ts run with
  --asset-origin ${programReleaseOrigin}.
  Credentials come from R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.`;

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { "dry-run": { type: "boolean", default: false } },
  });
  const assets = positionals[0];
  assert.ok(assets && positionals.length === 1, usage);
  if (values["dry-run"]) {
    for (const object of planRelease(assets).objects) {
      console.log(
        `${object.sha256}  ${object.bytes.byteLength}  ${object.contentType}  ${object.key}`,
      );
    }
    return;
  }
  const receipt = await publishRelease(assets, originApiFromEnv());
  console.log(JSON.stringify(receipt, null, 2));
}

if (import.meta.main) await main(process.argv.slice(2));
