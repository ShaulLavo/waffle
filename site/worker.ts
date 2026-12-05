// Serves the Waffle site at the apex and answers every other waffleos.dev name.
//
// The `*.waffleos.dev/*` route is the zone's least specific one. A subdomain with its own app
// (`bun.waffleos.dev/*`, the `*-pv.waffleos.dev/*` previews) owns a more specific route in that
// app's Wrangler config, which wins, so only names nobody serves reach this Worker. They get the
// site's 404 page with a 404 status.

/** The site's own host. */
const APEX = "waffleos.dev";

interface Env {
  readonly ASSETS: { fetch(request: Request | URL | string): Promise<Response> };
}

function isPage(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").startsWith("text/html");
}

/** The 404 page's own stylesheet, fonts and icon, including a 304 for a cached copy. */
function isAsset(response: Response): boolean {
  const found = response.ok || response.status === 304;
  return found && !isPage(response);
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
    return unknownHost(request, env);
  },
};
