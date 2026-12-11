import { expect, setDefaultTimeout, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { THREAD_PRELOAD } from "../browser/worker/preload.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const execute = promisify(execFile)
const marker = "preview1 bootstrap failure"
type Stage = "missing" | "evaluation" | "bootstrap" | "observed-bootstrap" | "preload"

const host = `
  import { Worker } from "node:worker_threads";
  import { pathToFileURL } from "node:url";
  const worker = new Worker(pathToFileURL(process.argv[1]), { execArgv: [] });
  try {
    const failure = await new Promise((resolve, reject) => {
      worker.once("error", error => resolve({ kind: "error", message: error.message }));
      worker.once("message", resolve);
      worker.once("exit", code => reject(new Error("Worker exited without reporting: " + code)));
      worker.postMessage(JSON.parse(process.argv[2]));
    });
    process.stdout.write(JSON.stringify(failure));
  } finally {
    await worker.terminate();
  }
`

async function observeFailure(stage: Stage): Promise<unknown> {
  const directory = await mkdtemp(join(tmpdir(), "waffle-preview1-startup-"))
  try {
    const transpiler = new Bun.Transpiler({ loader: "ts" })
    const transpile = async (file: string) =>
      transpiler.transformSync(await Bun.file(join(import.meta.dir, "../browser", file)).text())
    const entry = await transpile("preview1-worker.ts")
    // Keep the real protocol next to the entry. Only the dynamic bootstrap is a fixture.
    await mkdir(join(directory, "worker"))
    await writeFile(join(directory, "worker/preload.js"), await transpile("worker/preload.ts"))
    // Node otherwise escalates unhandled rejections into host errors, unlike browser Workers.
    const dispatch = `
      import { parentPort } from "node:worker_threads";
      process.on("unhandledRejection", error => {
        parentPort.postMessage({ kind: "rejection", message: error.message });
      });
      parentPort.on("message", data => { globalThis.onmessage({ data }); });
    `
    await writeFile(join(directory, "package.json"), '{"type":"module"}')
    await writeFile(join(directory, "entry.js"), dispatch + entry)
    if (stage !== "missing") await writeBootstrap(directory, stage)
    const request = stage === "observed-bootstrap" ? [] : {}
    const message = stage === "preload" ? { type: THREAD_PRELOAD } : request
    const result = await execute(
      "node",
      ["--input-type=module", "--eval", host, join(directory, "entry.js"), JSON.stringify(message)],
      { timeout: CHILD_LIMIT_MS },
    )
    return JSON.parse(result.stdout)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function writeBootstrap(directory: string, stage: Exclude<Stage, "missing">) {
  const bootstrap = [
    `export async function preloadThread() { throw new Error(${JSON.stringify(marker)}); }`,
    `export async function bootstrapPreview1() { throw new Error(${JSON.stringify(marker)}); }`,
    `export async function bootstrapObservedPreview1() { throw new Error(${JSON.stringify(marker)}); }`,
  ].join("\n")
  const source = stage === "evaluation" ? `throw new Error(${JSON.stringify(marker)});` : bootstrap
  await writeFile(join(directory, "worker.js"), source)
}

test.each([
  "missing",
  "evaluation",
  "bootstrap",
  "observed-bootstrap",
  "preload",
] satisfies Stage[])(
  "Preview 1 bootstrap %s failure reaches the host Worker error path",
  async (stage) => {
    const failure = await observeFailure(stage)
    expect(failure).toMatchObject({ kind: "error" })
    if (stage !== "missing") expect(failure).toEqual({ kind: "error", message: marker })
  },
)
