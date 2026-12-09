/**
 * Consumer qualification for a published registry release (registry-hosting-ops section 5,
 * "Isolated application"; static-registry spec section 4.3 step 4).
 *
 * Installs every catalog family straight from the registry with `bun install`, proves the
 * resolved closure fetched program archives only from the release prefix (no GitHub release
 * asset) and the runtime only from its exact npm tarball, then serves a cross-origin-isolated
 * page built from the installed runtime. The page must pass `probeRuntimeSupport()` and read the
 * catalog with a CORS-mode Fetch whose bytes match the pinned digest.
 *
 * Only `runFixture` calls this, after it has read every catalog archive URL with
 * `redirect: "manual"` and required a direct 200 from the registry. Together with the exact
 * lockfile resolutions, that shows the install fetched program archives only from the release
 * prefix, with no redirect to another host.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

import type { ReleaseManifest } from "./program-release.ts";
import { assertLockfile, runtimePackageName } from "./program-release.ts";

const installTimeoutMs = 600_000;
const supportWorker = "browser/worker/support.ts";
const githubReleaseAsset = "/releases/download/";

export const browserEngines = ["chromium", "firefox", "webkit"] as const;
export type BrowserEngine = (typeof browserEngines)[number];

/**
 * Every program family and the runtime resolve to their exact catalog URLs (the producer's own
 * lockfile gate), and nothing in the installed closure names a GitHub release asset.
 */
export function assertResolvedClosure(project: string, manifest: ReleaseManifest): void {
  const urls = new Map(manifest.packages.map((pkg) => [pkg.name, pkg.url]));
  urls.set(runtimePackageName, manifest.runtime.url);
  assertLockfile(project, urls);
  const lock = readFileSync(join(project, "bun.lock"), "utf8");
  assert.ok(!lock.includes(githubReleaseAsset), "Install resolved a GitHub release asset");
}

function install(project: string, manifest: ReleaseManifest): void {
  const dependencies = Object.fromEntries(
    manifest.packages
      .map((pkg) => [pkg.name, pkg.url])
      .concat([[runtimePackageName, manifest.runtime.url]]),
  );
  const consumer = { name: "registry-consumer", private: true, type: "module", dependencies };
  writeFileSync(join(project, "package.json"), `${JSON.stringify(consumer, null, 2)}\n`);
  execFileSync("bun", ["install", "--linker=hoisted", "--ignore-scripts", "--save-text-lockfile"], {
    cwd: project,
    // A fresh cache, so every archive is fetched from the URL the lockfile records.
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(project, ".bun-cache") },
    stdio: "pipe",
    timeout: installTimeoutMs,
  });
  assertResolvedClosure(project, manifest);
}

const pageSource = `import { probeRuntimeSupport } from "${runtimePackageName}";
const catalogUrl = new URL(location.href).searchParams.get("catalog");
async function qualify() {
  const support = await probeRuntimeSupport();
  const response = await fetch(catalogUrl, { mode: "cors", credentials: "omit" });
  const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return { isolated: crossOriginIsolated, support, status: response.status, sha256 };
}
globalThis.registryQualification = qualify();
`;

async function buildPage(project: string): Promise<string> {
  const site = join(project, "site");
  writeFileSync(join(project, "page.ts"), pageSource);
  const page = await Bun.build({
    entrypoints: [join(project, "page.ts")],
    outdir: site,
    target: "browser",
  });
  assert.ok(page.success, String(page.logs));
  const runtime = join(project, "node_modules", runtimePackageName);
  const worker = await Bun.build({
    entrypoints: [join(runtime, supportWorker)],
    outdir: join(site, "browser/worker"),
    target: "browser",
  });
  assert.ok(worker.success, String(worker.logs));
  return site;
}

/** Serves the built page with COOP/COEP; `.ts` worker URLs map to their built `.js`. */
function serveIsolated(site: string) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      const relative = path === "/" ? "index.html" : path.slice(1).replace(/\.ts$/, ".js");
      const file = resolve(site, relative);
      if (!file.startsWith(`${site}/`)) return new Response("outside", { status: 403 });
      const type = extname(file) === ".html" ? "text/html" : "text/javascript";
      return new Response(Bun.file(file), {
        headers: {
          "content-type": type,
          "cross-origin-opener-policy": "same-origin",
          "cross-origin-embedder-policy": "require-corp",
        },
      });
    },
  });
}

export async function qualifyConsumer(
  manifest: ReleaseManifest,
  catalogUrl: string,
  catalogSha256: string,
  engine: BrowserEngine,
) {
  const project = mkdtempSync(join(tmpdir(), "registry-consumer-"));
  const server = { stop: () => {} };
  try {
    install(project, manifest);
    const site = await buildPage(project);
    writeFileSync(
      join(site, "index.html"),
      '<!doctype html><script type="module" src="/page.js"></script>',
    );
    const served = serveIsolated(site);
    server.stop = () => served.stop(true);
    const playwright = await import("playwright");
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage();
      const query = new URLSearchParams({ catalog: catalogUrl });
      await page.goto(`http://localhost:${served.port}/?${query}`);
      await page.waitForFunction(() => "registryQualification" in globalThis);
      const result = await page.evaluate(
        () => (globalThis as { registryQualification?: Promise<unknown> }).registryQualification,
      );
      const outcome = result as {
        isolated: boolean;
        support: { worker: boolean; sharedArrayBuffer: boolean };
        status: number;
        sha256: string;
      };
      assert.equal(outcome.isolated, true, "Consumer page is not cross-origin isolated");
      assert.equal(outcome.support.worker, true, "probeRuntimeSupport: module worker failed");
      assert.equal(
        outcome.support.sharedArrayBuffer,
        true,
        "probeRuntimeSupport: no shared memory",
      );
      assert.equal(outcome.status, 200, "Consumer catalog status");
      assert.equal(outcome.sha256, catalogSha256, "Consumer catalog digest");
      return { engine, version: browser.version(), ...outcome };
    } finally {
      await browser.close();
    }
  } finally {
    server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}
