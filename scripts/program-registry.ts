/**
 * Shared deployment contract for the static program registry at `packages.waffleos.dev`.
 *
 * One R2 Standard bucket serves immutable program releases through a Cloudflare custom domain.
 * This module is the single versioned source for the bucket, hostname, object metadata, bucket
 * CORS and the zone Cache and Response Header Transform rules. The publisher, the hosting
 * apply/check command and the live delivery fixture all read it.
 */

export const registry = {
  host: "packages.waffleos.dev",
  bucket: "waffle-packages",
  /** Every public object lives under this versioned prefix. */
  publicPrefix: "/v1/",
  /** Immutable, write-once program releases: `<releasePrefix><release-id>/<file>`. */
  releasePrefix: "/v1/program-releases/",
  minTls: "1.2",
} as const;

export const registryOrigin = `https://${registry.host}`;
export const programReleaseOrigin = `${registryOrigin}${registry.releasePrefix.replace(/\/$/, "")}`;

/** Consumers read the catalog with this bound before parsing; publication refuses larger ones. */
export const catalogByteLimit = 16 * 1024 * 1024;

export const immutableCacheControl = "public, max-age=31536000, immutable";
export const errorCacheControl = "no-store";

/** Media types by object role. Archives keep their gzip bytes and never get a Content-Encoding. */
export const mediaType = {
  archive: "application/gzip",
  json: "application/json",
  text: "text/plain; charset=utf-8",
} as const;

export const releaseFiles = {
  manifest: "program-release.json",
  catalog: "catalog.json",
  sums: "SHA256SUMS",
  sourceSums: "SOURCE-SHA256SUMS",
} as const;

export function mediaTypeFor(filename: string): string {
  if (filename.endsWith(".tgz") || filename.endsWith(".tar.gz")) return mediaType.archive;
  if (filename.endsWith(".json")) return mediaType.json;
  if (filename === releaseFiles.sums || filename === releaseFiles.sourceSums) return mediaType.text;
  throw new Error(`No registry media type for ${filename}`);
}

export function releaseKey(releaseId: string, filename: string): string {
  assertReleaseId(releaseId);
  assertFilename(filename);
  return `${registry.releasePrefix.slice(1)}${releaseId}/${filename}`;
}

export function assertReleaseId(releaseId: string): void {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(releaseId) || releaseId.includes("..")) {
    throw new Error(`Not a registry release id: ${releaseId}`);
  }
}

function assertFilename(filename: string): void {
  if (!/^[A-Za-z0-9][\w.@+-]*$/.test(filename) || filename.includes("..")) {
    throw new Error(`Not a registry object name: ${filename}`);
  }
}

/** Bucket CORS: anonymous public reads only. Response transforms still set the final headers. */
export const bucketCors = [
  {
    id: "public-read",
    allowed: { origins: ["*"], methods: ["GET", "HEAD"], headers: ["*"] },
    exposeHeaders: ["ETag", "CF-Cache-Status", "Retry-After", "Content-Length"],
    maxAgeSeconds: 86_400,
  },
] as const;

export const rulePhase = {
  cache: "http_request_cache_settings",
  responseHeaders: "http_response_headers_transform",
} as const;

export type RulePhase = (typeof rulePhase)[keyof typeof rulePhase];

/** Rules this deployment owns carry this `ref` prefix; apply never touches any other rule. */
export const ruleRefPrefix = "waffle_registry_";

export interface ZoneRule {
  readonly ref: string;
  readonly description: string;
  readonly expression: string;
  readonly action: string;
  readonly action_parameters: Record<string, unknown>;
  readonly enabled: true;
}

const onHost = `http.host eq "${registry.host}"`;
const inPublic = `starts_with(http.request.uri.path, "${registry.publicPrefix}")`;
const inReleases = `starts_with(http.request.uri.path, "${registry.releasePrefix}")`;

/**
 * Appended after the zone's other rules, so they win for the registry host. Release paths are
 * cache-eligible whatever their extension (JSON and extensionless sums included) and keep the
 * stored immutable Cache-Control. 4xx/5xx are never stored, so a miss cannot hide a later
 * publication. Everything else on the host bypasses the cache.
 */
export const zoneRules: Readonly<Record<RulePhase, readonly ZoneRule[]>> = {
  [rulePhase.cache]: [
    {
      ref: `${ruleRefPrefix}bypass`,
      description: "Program registry: bypass cache outside immutable releases",
      expression: `(${onHost} and not ${inReleases})`,
      action: "set_cache_settings",
      action_parameters: { cache: false },
      enabled: true,
    },
    {
      ref: `${ruleRefPrefix}immutable_releases`,
      description: "Program registry: cache immutable releases, never store errors",
      expression: `(${onHost} and ${inReleases})`,
      action: "set_cache_settings",
      action_parameters: {
        cache: true,
        edge_ttl: {
          mode: "respect_origin",
          status_code_ttl: [{ status_code_range: { from: 400, to: 599 }, value: -1 }],
        },
        browser_ttl: { mode: "respect_origin" },
      },
      enabled: true,
    },
  ],
  [rulePhase.responseHeaders]: [
    {
      ref: `${ruleRefPrefix}public_headers`,
      description: "Program registry: one public CORS and CORP header set",
      expression: `(${onHost} and ${inPublic})`,
      action: "rewrite",
      action_parameters: {
        headers: {
          "access-control-allow-origin": { operation: "set", value: "*" },
          "cross-origin-resource-policy": { operation: "set", value: "cross-origin" },
        },
      },
      enabled: true,
    },
    {
      ref: `${ruleRefPrefix}error_no_store`,
      description: "Program registry: errors are never cached by clients",
      expression: `(${onHost} and ${inPublic} and http.response.code ge 400)`,
      action: "rewrite",
      action_parameters: {
        headers: { "cache-control": { operation: "set", value: errorCacheControl } },
      },
      enabled: true,
    },
  ],
};
