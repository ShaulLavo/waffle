// Serves the Waffle site at the apex and answers every other waffleos.dev name.
//
// A `*.waffleos.dev/*` route sends every subdomain here, including names that have their own
// Custom Domain on another Worker, because a route outranks a Custom Domain on the same host.
// Those names are passed on unchanged. Any other name gets the site's 404 page with a 404 status.

/** The site's own host. */
const APEX = "waffleos.dev";

/** Subdomains served by another Worker's Custom Domain. Add a name here when it goes live. */
const OTHER_HOSTS: ReadonlySet<string> = new Set(["bun.waffleos.dev"]);

interface Env {
  readonly ASSETS: { fetch(request: Request | URL | string): Promise<Response> };
}

function isPage(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").startsWith("text/html");
}

/** Points the 404 page's site links at the apex, so "home" leaves the unknown host. */
function linkToApex(page: Response): Response {
  return new HTMLRewriter()
    .on("a[href^='/']", {
      element(link) {
        const href = link.getAttribute("href") ?? "/";
        if (!href.startsWith("//")) link.setAttribute("href", `https://${APEX}${href}`);
      },
    })
    .transform(page);
}

async function unknownHost(request: Request, env: Env): Promise<Response> {
  // The 404 page's stylesheet, fonts and icon load from this host; serve those as they are.
  const asset = await env.ASSETS.fetch(request);
  if (asset.ok && !isPage(asset)) return asset;
  const page = await env.ASSETS.fetch(new URL("/404", request.url));
  return linkToApex(new Response(page.body, { status: 404, headers: page.headers }));
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const host = new URL(request.url).hostname;
    if (host === APEX) return env.ASSETS.fetch(request);
    if (OTHER_HOSTS.has(host)) return fetch(request);
    return unknownHost(request, env);
  },
};
