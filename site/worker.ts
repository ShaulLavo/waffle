// Serves the Waffle site at the apex and answers every other waffleos.dev name.
//
// A `*.waffleos.dev/*` route sends every subdomain here, including names that have their own
// Custom Domain on another Worker, because a route outranks a Custom Domain on the same host.
// Those names are passed on unchanged. Any other name gets the site's 404 page with a 404 status.
// Preview hosts (`*-pv.waffleos.dev`) never reach this Worker: their own, more specific route wins.

/** The site's own host. */
const APEX = "waffleos.dev";

/**
 * Subdomains served by another Worker's Custom Domain. Cloudflare runs this route before any
 * Custom Domain, so a live name missing here would get the 404 page. Add a name when it goes live.
 */
const OTHER_HOSTS: ReadonlySet<string> = new Set(["bun.waffleos.dev"]);

interface Env {
  readonly ASSETS: { fetch(request: Request | URL | string): Promise<Response> };
}

function isPage(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").startsWith("text/html");
}

/** The 404 page's own stylesheet, fonts and icon, including a 304 for a cached copy. */
function isAsset(response: Response): boolean {
  if (response.status === 304) return true;
  return response.ok && !isPage(response);
}

async function unknownHost(request: Request, env: Env): Promise<Response> {
  const asset = await env.ASSETS.fetch(request);
  if (isAsset(asset)) return asset;
  const page = await env.ASSETS.fetch(new URL("/404", request.url));
  return new Response(page.body, { status: 404, headers: page.headers });
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const host = new URL(request.url).hostname;
    if (host === APEX) return env.ASSETS.fetch(request);
    if (OTHER_HOSTS.has(host)) return fetch(request);
    return unknownHost(request, env);
  },
};
