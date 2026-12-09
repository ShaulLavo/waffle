/**
 * Applies or checks the registry's Cloudflare deployment from `program-registry.ts`.
 *
 * `apply` creates the R2 Standard bucket when absent, attaches the custom domain, sets bucket
 * CORS, reserves the hostname from wildcard Worker routes with a script-less route, and
 * reconciles only the zone rules whose `ref` starts with `waffle_registry_` (other rules in the
 * same phase are never rewritten), then purges the hostname when anything changed so cached
 * responses pick up new headers. `check` reads the same state and fails on any difference.
 *
 * `CLOUDFLARE_API_TOKEN` needs R2, Workers routes, Cache Rules (`cache-settings`) and Response
 * Header Transform Rules (`zone-transform-rules`) and cache purge access. `CLOUDFLARE_ACCOUNT_ID` is optional
 * when the token sees exactly one account.
 */
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import {
  bucketCors,
  registry,
  ruleRefPrefix,
  zoneRules,
  type RulePhase,
  type ZoneRule,
} from "./program-registry.ts";

const apiBase = "https://api.cloudflare.com/client/v4";
const requestTimeoutMs = 60_000;
const httpNotFound = 404;

export const hostingMode = { apply: "apply", check: "check" } as const;
type HostingMode = (typeof hostingMode)[keyof typeof hostingMode];

interface Envelope<T> {
  readonly success: boolean;
  readonly result: T;
  readonly errors?: readonly { code: number; message: string }[];
}

interface CustomDomain {
  readonly domain: string;
  readonly enabled: boolean;
  readonly minTLS?: string;
  readonly zoneId?: string;
}

interface WorkerRoute {
  readonly id: string;
  readonly pattern: string;
  readonly script?: string | null;
}

interface StoredRule extends Partial<ZoneRule> {
  readonly id?: string;
  readonly version?: string;
  readonly last_updated?: string;
}

export class CloudflareApi {
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(token: string, fetchImpl: typeof fetch = fetch) {
    this.#token = token;
    this.#fetch = fetchImpl;
  }

  /** Like `call`, but reports a refused write as `false` instead of throwing. */
  async attempt(method: string, path: string, body: unknown): Promise<boolean> {
    try {
      await this.call(method, path, body);
      return true;
    } catch {
      return false;
    }
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T | undefined> {
    const response = await this.#fetch(`${apiBase}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (method === "GET" && response.status === httpNotFound) return undefined;
    const envelope = (await response.json()) as Envelope<T>;
    const errors = JSON.stringify(envelope.errors ?? []);
    assert.ok(envelope.success, `${method} ${path}: HTTP ${response.status} ${errors}`);
    return envelope.result;
  }
}

export function zoneName(host: string): string {
  return host.split(".").slice(-2).join(".");
}

function ownedRule(rule: StoredRule) {
  return {
    ref: rule.ref,
    description: rule.description,
    expression: rule.expression,
    action: rule.action,
    action_parameters: rule.action_parameters,
    enabled: rule.enabled,
  };
}

/**
 * Registry rules must equal the declared set, in order, and be the phase's last rules: later
 * rules override earlier ones, so a foreign rule after ours could undo registry caching.
 */
export function rulesMatch(stored: readonly StoredRule[], declared: readonly ZoneRule[]): boolean {
  const tail = stored.slice(stored.length - declared.length);
  const owned = stored.filter((rule) => rule.ref?.startsWith(ruleRefPrefix));
  return (
    owned.length === declared.length &&
    stored.length >= declared.length &&
    isDeepStrictEqual(
      tail.map(ownedRule),
      declared.map((rule) => ({ ...rule })),
    )
  );
}

class Hosting {
  readonly drift: string[] = [];
  changed = false;

  constructor(
    private readonly api: CloudflareApi,
    private readonly mode: HostingMode,
    private readonly account: string,
    private readonly zone: string,
  ) {}

  private differs(label: string): boolean {
    if (this.mode === hostingMode.check) this.drift.push(label);
    return this.mode === hostingMode.apply;
  }

  async bucket(): Promise<void> {
    const path = `/accounts/${this.account}/r2/buckets/${registry.bucket}`;
    const bucket = await this.api.call<{ storage_class?: string }>("GET", path);
    if (bucket) {
      assert.equal(bucket.storage_class ?? "Standard", "Standard", "Bucket is not R2 Standard");
      return;
    }
    if (!this.differs(`bucket ${registry.bucket} is missing`)) return;
    await this.api.call("POST", `/accounts/${this.account}/r2/buckets`, {
      name: registry.bucket,
      storageClass: "Standard",
    });
  }

  async domain(): Promise<void> {
    const path = `/accounts/${this.account}/r2/buckets/${registry.bucket}/domains/custom`;
    const listed = await this.api.call<{ domains: CustomDomain[] }>("GET", path);
    const current = listed?.domains.find((domain) => domain.domain === registry.host);
    const wanted = { enabled: true, minTLS: registry.minTls };
    if (current?.enabled === wanted.enabled && current.minTLS === wanted.minTLS) return;
    if (!this.differs(`custom domain ${registry.host} is missing or differs`)) return;
    if (current) {
      await this.api.call("PUT", `${path}/${registry.host}`, wanted);
      return;
    }
    await this.api.call("POST", path, { domain: registry.host, zoneId: this.zone, ...wanted });
  }

  async cors(): Promise<void> {
    const path = `/accounts/${this.account}/r2/buckets/${registry.bucket}/cors`;
    const current = await this.api.call<{ rules?: unknown[] }>("GET", path);
    const wanted = bucketCors.map((rule) => structuredClone(rule));
    if (isDeepStrictEqual(current?.rules ?? [], wanted)) return;
    if (!this.differs("bucket CORS differs")) return;
    this.changed = true;
    await this.api.call("PUT", path, { rules: wanted });
  }

  async route(): Promise<void> {
    const path = `/zones/${this.zone}/workers/routes`;
    const pattern = `${registry.host}/*`;
    const routes = (await this.api.call<WorkerRoute[]>("GET", path)) ?? [];
    const current = routes.find((route) => route.pattern === pattern);
    assert.ok(
      !current?.script,
      `${pattern} is routed to Worker ${current?.script}; not replacing it`,
    );
    if (current) return;
    if (!this.differs(`script-less route ${pattern} is missing`)) return;
    await this.api.call("POST", path, { pattern });
  }

  /**
   * Edits only registry-owned rules through the per-rule API, so a concurrent change to another
   * site's rule in the same phase is never overwritten by a stale whole-phase snapshot.
   */
  async rules(phase: RulePhase, created = false): Promise<void> {
    const path = `/zones/${this.zone}/rulesets/phases/${phase}/entrypoint`;
    const entry = await this.api.call<{ id: string; rules?: StoredRule[] }>("GET", path);
    const stored = entry?.rules ?? [];
    const declared = zoneRules[phase];
    if (rulesMatch(stored, declared)) return;
    if (!this.differs(`${phase} rules differ or are not last`)) return;
    this.changed = true;
    if (!entry) {
      assert.ok(!created, `${phase} entrypoint is still missing after creation`);
      const ruleset = { name: `zone ${phase}`, kind: "zone", phase, rules: declared };
      const made = await this.api.attempt("POST", `/zones/${this.zone}/rulesets`, ruleset);
      // Someone else created the phase first: re-read and edit only our rules.
      if (!made) await this.rules(phase, true);
      return;
    }
    const rules = `/zones/${this.zone}/rulesets/${entry.id}/rules`;
    for (const rule of stored.filter((item) => item.ref?.startsWith(ruleRefPrefix))) {
      await this.api.call("DELETE", `${rules}/${rule.id}`);
    }
    for (const rule of declared) await this.api.call("POST", rules, rule);
  }

  /** Cached responses keep their old headers until purged, so any applied change purges. */
  async purge(): Promise<void> {
    if (!this.changed) return;
    await this.api.call("POST", `/zones/${this.zone}/purge_cache`, { hosts: [registry.host] });
  }
}

async function accountId(api: CloudflareApi): Promise<string> {
  const configured = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (configured) return configured;
  const accounts = (await api.call<{ id: string }[]>("GET", "/accounts")) ?? [];
  assert.equal(accounts.length, 1, "Set CLOUDFLARE_ACCOUNT_ID; the token sees several accounts");
  return accounts[0]?.id ?? "";
}

export async function zoneId(api: CloudflareApi): Promise<string> {
  const name = zoneName(registry.host);
  const zones = await api.call<{ id: string }[]>("GET", `/zones?name=${name}`);
  const id = zones?.[0]?.id;
  assert.ok(id, `Zone ${name} is not visible to the token`);
  return id;
}

export async function reconcile(api: CloudflareApi, mode: HostingMode): Promise<string[]> {
  const hosting = new Hosting(api, mode, await accountId(api), await zoneId(api));
  await hosting.bucket();
  await hosting.domain();
  await hosting.cors();
  await hosting.route();
  for (const phase of Object.keys(zoneRules) as RulePhase[]) await hosting.rules(phase);
  await hosting.purge();
  return hosting.drift;
}

async function main(argv: string[]) {
  const mode = argv[0];
  assert.ok(
    argv.length === 1 && (mode === hostingMode.apply || mode === hostingMode.check),
    "Usage: bun scripts/program-registry-hosting.ts apply|check",
  );
  const token = process.env.CLOUDFLARE_API_TOKEN;
  assert.ok(token, "Set CLOUDFLARE_API_TOKEN in the environment");
  const drift = await reconcile(new CloudflareApi(token), mode);
  for (const item of drift) console.error(`drift: ${item}`);
  assert.equal(drift.length, 0, "Registry hosting differs from scripts/program-registry.ts");
  console.log(`${registry.host}: hosting ${mode === hostingMode.apply ? "applied" : "matches"}`);
}

if (import.meta.main) await main(process.argv.slice(2));
