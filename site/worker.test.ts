import { afterEach, expect, test } from "bun:test";
import worker from "./worker";

const page = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

/** A stand-in for the static assets: an index, a stylesheet and the 404 page. */
const env = {
  ASSETS: {
    async fetch(input: Request | URL | string): Promise<Response> {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path === "/") return page("<h1>Waffle</h1>");
      if (path === "/style.css") return new Response("body{}", { headers: { "content-type": "text/css" } });
      if (path === "/404") return page('<a href="/">Home</a> <a href="/docs/">Docs</a> <a href="#top">Top</a>', 404);
      return page("missing", 404);
    },
  },
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("the apex is served from the assets", async () => {
  const response = await worker.fetch(new Request("https://waffleos.dev/"), env);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("<h1>Waffle</h1>");
});

test("an unknown name gets the 404 page with a 404 status and links to the apex", async () => {
  for (const url of ["https://www.waffleos.dev/", "https://typo.waffleos.dev/any/path?q=1"]) {
    const response = await worker.fetch(new Request(url), env);
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).toContain('href="https://waffleos.dev/"');
    expect(body).toContain('href="https://waffleos.dev/docs/"');
    expect(body).toContain('href="#top"');
  }
});

test("an unknown name still serves the 404 page's assets", async () => {
  const response = await worker.fetch(new Request("https://www.waffleos.dev/style.css"), env);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/css");
});

test("a name with its own Worker is passed on unchanged", async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (input: Request) => {
    seen.push(input.url);
    return new Response("bun");
  }) as typeof fetch;
  const response = await worker.fetch(new Request("https://bun.waffleos.dev/playground/"), env);
  expect(await response.text()).toBe("bun");
  expect(seen).toEqual(["https://bun.waffleos.dev/playground/"]);
});
