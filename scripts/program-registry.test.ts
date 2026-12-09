import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CloudflareApi, hostingMode, reconcile, rulesMatch } from "./program-registry-hosting.ts";
import { releaseSums, runtimeReleaseUrl } from "./program-release.ts";
import {
  bucketCors as bucketCorsRules,
  immutableCacheControl,
  mediaType,
  mediaTypeFor,
  programReleaseOrigin,
  releaseKey,
  ruleRefPrefix,
  rulePhase,
  zoneRules,
} from "./program-registry.ts";
import { planRelease, publishRelease, uploadOutcome } from "./publish-program-registry.ts";

const tag = "programs-v0.0.92";
const base = `${programReleaseOrigin}/${tag}`;
const credentials = { accessKeyId: "fixture", secretAccessKey: "fixture" };
const runtimeBytes = "published runtime tarball";
const npmRuntime = (async () => new Response(runtimeBytes)) as unknown as typeof fetch;

function sha256(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

interface Stored {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentType: string | null;
  readonly cacheControl: string | null;
  readonly contentEncoding?: string;
}

function acceptsGzip(request: Request): boolean {
  return /\bgzip\b/.test(request.headers.get("accept-encoding") ?? "");
}

/** Like R2: a stored Content-Encoding is sent as-is to clients that accept it and decoded for the
 * rest, and text and JSON without one are compressed on the wire for clients that accept gzip. */
function encodedResponse(object: Stored, gzip: boolean, headers: Record<string, string>): Response {
  if (object.contentEncoding && !gzip)
    return new Response(Bun.gunzipSync(object.bytes), { headers });
  if (object.contentEncoding) {
    return new Response(object.bytes, {
      headers: { ...headers, "content-encoding": object.contentEncoding },
    });
  }
  if (!gzip || object.contentType === mediaType.archive)
    return new Response(object.bytes, { headers });
  return new Response(Bun.gzipSync(object.bytes), {
    headers: { ...headers, "content-encoding": "gzip" },
  });
}

/** An in-memory bucket with R2's create-only PutObject semantics. */
function fakeBucket() {
  const objects = new Map<string, Stored>();
  const puts: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const key = new URL(request.url).pathname.replace(/^\/bucket\//, "");
      if (!request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256")) {
        return new Response("unsigned", { status: 403 });
      }
      if (request.method === "PUT") {
        if (request.headers.get("if-none-match") === "*" && objects.has(key)) {
          return new Response("exists", { status: 412 });
        }
        puts.push(key);
        objects.set(key, {
          bytes: new Uint8Array(await request.arrayBuffer()),
          contentType: request.headers.get("content-type"),
          cacheControl: request.headers.get("cache-control"),
        });
        return new Response(null, { status: 200 });
      }
      const object = objects.get(key);
      if (!object) return new Response("missing", { status: 404 });
      const headers: Record<string, string> = {};
      if (object.contentType) headers["content-type"] = object.contentType;
      if (object.cacheControl) headers["cache-control"] = object.cacheControl;
      return encodedResponse(object, acceptsGzip(request), headers);
    },
  });
  return { server, objects, puts, endpoint: `http://127.0.0.1:${server.port}/bucket` };
}

function writeRelease(directory: string, assetBase = base) {
  const archive = "archive bytes";
  const source = "source bytes";
  const sourceSha = sha256(source);
  const archiveName = "waffle-os-sed-0.0.92.tgz";
  const sourceName = `waffle-os-sed-source-${sourceSha}.tar.gz`;
  writeFileSync(join(directory, archiveName), archive);
  writeFileSync(join(directory, sourceName), source);
  const manifest = {
    schema: "waffle-program-release/3",
    operation: "release",
    tag,
    version: "0.0.92",
    dirty: false,
    tagState: "tagged",
    assetBase,
    licenseGate: { verified: true },
    runtime: {
      version: "0.0.176",
      url: runtimeReleaseUrl("0.0.176"),
      bytes: runtimeBytes.length,
      sha256: sha256(runtimeBytes),
      input: { kind: "published-release" },
    },
    packages: [
      {
        name: "@waffle-os/sed",
        filename: archiveName,
        url: `${assetBase}/${archiveName}`,
        bytes: archive.length,
        sha256: sha256(archive),
        correspondingSource: {
          filename: sourceName,
          url: `${assetBase}/${sourceName}`,
          sha256: sourceSha,
        },
      },
    ],
  };
  writeFileSync(join(directory, "program-release.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const sums = releaseSums(manifest as never);
  writeFileSync(join(directory, "SHA256SUMS"), sums.sums);
  writeFileSync(join(directory, "SOURCE-SHA256SUMS"), sums.sourceSums);
  return manifest;
}

describe("registry publication", () => {
  let scratch = "";
  let bucket: ReturnType<typeof fakeBucket>;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "program-registry-"));
    bucket = fakeBucket();
  });

  afterAll(() => {
    bucket.server.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  });

  test("uploads artifacts before the manifest and its byte-identical catalog", async () => {
    const assets = join(scratch, "release");
    rmSync(assets, { recursive: true, force: true });
    mkdirSync(assets);
    writeRelease(assets);
    const receipt = await publishRelease(
      assets,
      { endpoint: bucket.endpoint, ...credentials },
      npmRuntime,
    );
    expect(receipt.baseUrl).toBe(base);
    expect(receipt.objects.every((item) => item.outcome === uploadOutcome.created)).toBe(true);
    expect(bucket.puts.slice(-2)).toEqual([
      releaseKey(tag, "program-release.json"),
      releaseKey(tag, "catalog.json"),
    ]);
    const manifest = bucket.objects.get(releaseKey(tag, "program-release.json"));
    const catalog = bucket.objects.get(releaseKey(tag, "catalog.json"));
    expect(catalog?.bytes).toEqual(manifest?.bytes);
    expect(receipt.catalogSha256).toBe(sha256(manifest?.bytes ?? new Uint8Array()));
    for (const object of bucket.objects.values()) {
      expect(object.cacheControl).toBe(immutableCacheControl);
    }
    expect(bucket.objects.get(releaseKey(tag, "SHA256SUMS"))?.contentType).toBe(mediaType.text);

    const retry = await publishRelease(
      assets,
      { endpoint: bucket.endpoint, ...credentials },
      npmRuntime,
    );
    expect(retry.objects.every((item) => item.outcome === uploadOutcome.identical)).toBe(true);

    const otherRuntime = (async () => new Response("other bytes")) as unknown as typeof fetch;
    const unpublished = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    const api = { endpoint: bucket.endpoint, ...credentials };
    await expect(publishRelease(assets, api, otherRuntime)).rejects.toThrow(/runtime size differs/);
    await expect(publishRelease(assets, api, unpublished)).rejects.toThrow(/not published/);

    const key = releaseKey(tag, "SHA256SUMS");
    const original = bucket.objects.get(key);
    bucket.objects.set(key, { ...original!, bytes: new TextEncoder().encode("other\n") });
    await expect(
      publishRelease(assets, { endpoint: bucket.endpoint, ...credentials }, npmRuntime),
    ).rejects.toThrow(/already exists with different bytes/);
    bucket.objects.set(key, original!);

    // A pre-existing archive stored gzipped with a Content-Encoding decodes to the declared bytes,
    // but the registry contract forbids a Content-Encoding on archives, so it is refused.
    const archiveKey = releaseKey(tag, "waffle-os-sed-0.0.92.tgz");
    const archive = bucket.objects.get(archiveKey)!;
    bucket.objects.set(archiveKey, {
      ...archive,
      bytes: Bun.gzipSync(archive.bytes),
      contentEncoding: "gzip",
    });
    await expect(
      publishRelease(assets, { endpoint: bucket.endpoint, ...credentials }, npmRuntime),
    ).rejects.toThrow(/waffle-os-sed-0\.0\.92\.tgz: content-encoding/);
    bucket.objects.set(archiveKey, archive);
  });

  test("refuses a release packed for another origin or with changed bytes", () => {
    const github = join(scratch, "github");
    mkdirSync(github);
    writeRelease(github, `https://github.com/ShaulLavo/waffle/releases/download/${tag}`);
    expect(() => planRelease(github)).toThrow(/was not packed for/);

    const changed = join(scratch, "changed");
    mkdirSync(changed);
    writeRelease(changed);
    writeFileSync(join(changed, "waffle-os-sed-0.0.92.tgz"), "tampered");
    expect(() => planRelease(changed)).toThrow(/bytes differ from the release manifest/);

    const staleSums = join(scratch, "stale-sums");
    mkdirSync(staleSums);
    writeRelease(staleSums);
    writeFileSync(join(staleSums, "SOURCE-SHA256SUMS"), "0  other.tar.gz\n");
    expect(() => planRelease(staleSums)).toThrow(/SOURCE-SHA256SUMS: bytes differ/);

    const candidate = join(scratch, "candidate");
    mkdirSync(candidate);
    const manifest = writeRelease(candidate);
    const local = {
      ...manifest,
      runtime: { ...manifest.runtime, input: { kind: "local-candidate" } },
    };
    writeFileSync(join(candidate, "program-release.json"), JSON.stringify(local));
    expect(() => planRelease(candidate)).toThrow(/not a published release/);
  });
});

describe("registry contract", () => {
  test("object roles map to fixed media types and safe keys", () => {
    expect(mediaTypeFor("a-0.0.1.tgz")).toBe(mediaType.archive);
    expect(mediaTypeFor("a-source-x.tar.gz")).toBe(mediaType.archive);
    expect(mediaTypeFor("catalog.json")).toBe(mediaType.json);
    expect(mediaTypeFor("SOURCE-SHA256SUMS")).toBe(mediaType.text);
    expect(() => mediaTypeFor("index.html")).toThrow(/No registry media type/);
    expect(releaseKey(tag, "catalog.json")).toBe(`v1/program-releases/${tag}/catalog.json`);
    expect(() => releaseKey("../x", "catalog.json")).toThrow(/release id/);
    expect(() => releaseKey(tag, "a/b.json")).toThrow(/object name/);
  });

  test("registry rules must equal the declared set and be the phase's last rules", () => {
    const declared = zoneRules[rulePhase.cache];
    const stored = (rule: (typeof declared)[number]) => ({ ...rule, id: rule.ref, version: "2" });
    const foreign = {
      id: "1",
      ref: "site_assets",
      expression: "true",
      action: "set_cache_settings",
    };
    expect(rulesMatch([foreign].concat(declared.map(stored) as never[]), declared)).toBe(true);
    expect(rulesMatch(declared.map(stored).concat([foreign] as never[]), declared)).toBe(false);
    expect(rulesMatch(declared.slice(0, 1).map(stored), declared)).toBe(false);
    const stale = { ...stored(declared[0]!), ref: `${ruleRefPrefix}old` };
    expect(rulesMatch([stale].concat(declared.map(stored)), declared)).toBe(false);
    const changed = declared.map(stored).map((rule) => ({ ...rule, expression: "true" }));
    expect(rulesMatch(changed, declared)).toBe(false);
  });

  test("a phase created concurrently is edited per rule, never replaced", async () => {
    const declared = zoneRules[rulePhase.cache];
    const foreign = {
      id: "f1",
      ref: "site_assets",
      expression: "true",
      action: "set_cache_settings",
    };
    const calls: string[] = [];
    let phaseExists = false;
    const ok = (result: unknown) => Response.json({ success: true, result });
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);
      const path = url.pathname.replace("/client/v4", "");
      if (path === "/accounts") return ok([{ id: "acct" }]);
      if (path === "/zones") return ok([{ id: "zone" }]);
      if (path.includes("/r2/buckets/") && path.endsWith("/domains/custom")) {
        return ok({ domains: [{ domain: "packages.waffleos.dev", enabled: true, minTLS: "1.2" }] });
      }
      if (path.endsWith("/cors")) return ok({ rules: JSON.parse(JSON.stringify(bucketCorsRules)) });
      if (path.includes("/r2/buckets/")) return ok({ storage_class: "Standard" });
      if (path.endsWith("/workers/routes"))
        return ok([{ id: "r", pattern: "packages.waffleos.dev/*" }]);
      if (path === `/zones/zone/rulesets/phases/${rulePhase.cache}/entrypoint`) {
        if (!phaseExists) return new Response("{}", { status: 404 });
        return ok({ id: "rs", rules: [foreign] });
      }
      if (path === "/zones/zone/rulesets" && method === "POST") {
        phaseExists = true;
        return Response.json({ success: false, errors: [{ code: 20217, message: "exists" }] });
      }
      if (path.startsWith("/zones/zone/rulesets/rs/rules")) return ok({});
      if (path.includes("/rulesets/phases/"))
        return ok({ id: "other", rules: zoneRules[rulePhase.responseHeaders] });
      if (path.endsWith("/purge_cache")) return ok({});
      throw new Error(`unexpected ${method} ${path}`);
    }) as unknown as typeof fetch;
    await reconcile(new CloudflareApi("token", fakeFetch), hostingMode.apply);
    expect(calls.some((call) => call.startsWith("PUT ") && call.includes("/rulesets"))).toBe(false);
    expect(
      calls.filter((call) => call === "POST /client/v4/zones/zone/rulesets/rs/rules"),
    ).toHaveLength(declared.length);
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
    expect(calls).toContain("POST /client/v4/zones/zone/purge_cache");
  });
});
