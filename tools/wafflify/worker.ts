import { session, type Job, type Program } from "./session.ts"

async function load(file: string) {
  const response = await fetch("/" + file)
  if (!response.ok) throw new Error(`Cannot load ${file}`)
  return new Uint8Array(await response.arrayBuffer())
}

self.onmessage = async ({ data }: MessageEvent<{ job: Job; program: Program }>) => {
  try {
    self.postMessage({ result: await session(data.job, data.program, load, "/host.js") })
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
