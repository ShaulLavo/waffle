import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { chromium, firefox, webkit, type Page } from "playwright"
import { Job, type Program, type session } from "./session.ts"

const browsers = { chromium, firefox, webkit }
const node = "node"
export const engines = [node].concat(Object.keys(browsers))
type Result = Awaited<ReturnType<typeof session>>
export interface Request {
  job: Job
  program: Program
  files: Record<string, string>
  host: string
}

async function bundle(entry: string) {
  const result = await Bun.build({ entrypoints: [entry], target: "browser" })
  if (!result.success) throw new AggregateError(result.logs, "Cannot bundle benchmark")
  return new Response(result.outputs[0], { headers: { "Content-Type": "text/javascript" } })
}

async function serve(request: Request) {
  const routes = new Map<string, Response>()
  routes.set("/", new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }))
  routes.set("/worker.js", await bundle(resolve(import.meta.dirname, "worker.ts")))
  if (request.job === Job.g4) routes.set("/host.js", await bundle(request.host))
  for (const [key, file] of Object.entries(request.files))
    routes.set("/" + key, new Response(Bun.file(file)))
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return routes.get(new URL(req.url).pathname)?.clone() ?? new Response(null, { status: 404 })
    },
  })
}

async function inWorker(page: Page, url: string, request: Request) {
  await page.goto(url)
  return page.evaluate(
    ({ job, program, deadline }) =>
      new Promise<Result>((done, fail) => {
        const worker = new Worker("/worker.js", { type: "module" })
        const timeout = setTimeout(() => fail(new Error("Benchmark worker stalled")), deadline)
        worker.onmessage = ({ data }) => {
          clearTimeout(timeout)
          if (data.error) return fail(new Error(data.error))
          done(data.result)
        }
        worker.onerror = (event) => fail(new Error(event.message))
        worker.postMessage({ job, program })
      }),
    { job: request.job, program: request.program, deadline: hangCap },
  )
}

const hangCap = 15 * 60 * 1000
async function browserSession(engine: keyof typeof browsers, request: Request) {
  const server = await serve(request)
  try {
    const browser = await browsers[engine].launch()
    try {
      const result = await inWorker(await browser.newPage(), server.url.href, request)
      return { version: browser.version(), result }
    } finally {
      await browser.close()
    }
  } finally {
    await server.stop(true)
  }
}

export function runEngine(
  engine: string,
  request: Request,
): Promise<{ version: string; result: Result }> {
  if (engine === node) {
    const script = resolve(import.meta.dirname, "node.ts")
    return Promise.resolve(
      JSON.parse(
        execFileSync(node, [script, JSON.stringify(request)], {
          encoding: "utf8",
          timeout: hangCap,
        }),
      ),
    )
  }
  if (!Object.hasOwn(browsers, engine)) throw new Error("Unknown engine " + engine)
  return browserSession(engine as keyof typeof browsers, request)
}
