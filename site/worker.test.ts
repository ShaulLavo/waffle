import { afterEach, expect, test } from "bun:test"
import worker from "./worker"

const page = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } })

/** A stand-in for the static assets: an index, a stylesheet and the 404 page. */
const env = {
  ASSETS: {
    async fetch(input: Request | URL | string): Promise<Response> {
      const path = new URL(input instanceof Request ? input.url : input).pathname
      const revalidated =
        input instanceof Request && input.headers.get("if-none-match") === '"page"'
      if (revalidated && path !== "/style.css") {
        return new Response(null, {
          status: 304,
          headers: { "content-type": "text/html; charset=utf-8", etag: '"page"' },
        })
      }
      if (path === "/") return page("<h1>Waffle</h1>")
      if (path === "/style.css") {
        const cached = input instanceof Request && input.headers.get("if-none-match") === '"css"'
        if (cached) return new Response(null, { status: 304, headers: { etag: '"css"' } })
        return new Response("body{}", { headers: { "content-type": "text/css", etag: '"css"' } })
      }
      if (path === "/404") return page('<a href="https://waffleos.dev/">Home</a>', 404)
      return page("missing", 404)
    },
  },
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

test("the apex is served from the assets", async () => {
  const response = await worker.fetch(new Request("https://waffleos.dev/"), env)
  expect(response.status).toBe(200)
  expect(await response.text()).toBe("<h1>Waffle</h1>")
})

test("an unknown name gets the 404 page with a 404 status", async () => {
  for (const url of ["https://www.waffleos.dev/", "https://typo.waffleos.dev/any/path?q=1"]) {
    const response = await worker.fetch(new Request(url), env)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('<a href="https://waffleos.dev/">Home</a>')
  }
})

test("an unknown name still serves the 404 page's assets", async () => {
  const response = await worker.fetch(new Request("https://www.waffleos.dev/style.css"), env)
  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toBe("text/css")
})

test("a cached asset on an unknown name keeps its 304", async () => {
  const request = new Request("https://www.waffleos.dev/style.css", {
    headers: { "if-none-match": '"css"' },
  })
  const response = await worker.fetch(request, env)
  expect(response.status).toBe(304)
})

test("revalidating a page on an unknown name still gets the 404 page", async () => {
  for (const url of ["https://www.waffleos.dev/", "https://www.waffleos.dev/missing"]) {
    const request = new Request(url, { headers: { "if-none-match": '"page"' } })
    const response = await worker.fetch(request, env)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('<a href="https://waffleos.dev/">Home</a>')
  }
})

test("every name other than the apex is unknown, and nothing is fetched upstream", async () => {
  globalThis.fetch = (async () => {
    throw new Error("unexpected upstream fetch")
  }) as unknown as typeof fetch
  const response = await worker.fetch(new Request("https://bun.waffleos.dev/playground/"), env)
  expect(response.status).toBe(404)
})
