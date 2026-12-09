import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mergeRules, rulesMatch } from "./program-registry-hosting.ts";
import {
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

function sha256(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

interface Stored {
  readonly bytes: Uint8Array;
  readonly contentType: string | null;
  readonly cacheControl: string | null;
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
      return new Response(object.bytes, { headers });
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
  writeFileSync(join(directory, "SHA256SUMS"), `${sha256(archive)}  ${archiveName}\n`);
  writeFileSync(join(directory, "SOURCE-SHA256SUMS"), `${sourceSha}  ${sourceName}\n`);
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
    const receipt = await publishRelease(assets, { endpoint: bucket.endpoint, ...credentials });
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

    const retry = await publishRelease(assets, { endpoint: bucket.endpoint, ...credentials });
    expect(retry.objects.every((item) => item.outcome === uploadOutcome.identical)).toBe(true);

    const key = releaseKey(tag, "SHA256SUMS");
    const original = bucket.objects.get(key);
    bucket.objects.set(key, { ...original!, bytes: new TextEncoder().encode("other\n") });
    await expect(
      publishRelease(assets, { endpoint: bucket.endpoint, ...credentials }),
    ).rejects.toThrow(/already exists with different bytes/);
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

  test("rule reconciliation keeps foreign rules and replaces only registry rules", () => {
    const declared = zoneRules[rulePhase.cache];
    const foreign = {
      id: "1",
      ref: "site_assets",
      expression: "true",
      action: "set_cache_settings",
      version: "3",
    };
    const stale = { ...declared[0]!, id: "2", ref: `${ruleRefPrefix}old`, version: "1" };
    const merged = mergeRules([foreign, stale], declared);
    expect(merged[0]).toEqual({
      id: "1",
      ref: "site_assets",
      expression: "true",
      action: "set_cache_settings",
    });
    expect(merged.slice(1)).toEqual(declared.map((rule) => ({ ...rule })));
    expect(rulesMatch([foreign, stale], declared)).toBe(false);
    const applied = merged.map((rule) => ({ ...rule, id: "x", version: "9" }));
    expect(rulesMatch(applied, declared)).toBe(true);
  });
});
