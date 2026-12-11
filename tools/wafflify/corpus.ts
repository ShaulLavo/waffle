import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Job, Program } from "./session.ts"

// Frozen checkpoint 2c references. Rebuilding V1b from the candidate would change
// the comparison: the original Python and dash controls use separate legacy EH links.
const references: Record<string, string> = {
  "dash.in.wasm": "1f4a78c756f54d3eeacf870b408901c608c23d5fd09dbdd40f0b32d554b37713",
  "dash.v0.wasm": "7784615580e975ca5336361ed0eff363aa60ae4fa235f76ef43203f3db6097aa",
  "dash.v1b.wasm": "3dce05fedc78037a13386422189e7449aba39b77c0d68ec64dd9621618987974",
  "python.in.wasm": "d3c1c0ae4a9809635bc00ffa7789e3f966acfcd1a87182cb01660d2d40cc8a07",
  "python.v0.wasm": "571b6eefa29b7d99058aca7b0d67fe714632769b6a1e0fa8db94c91be193cbb3",
  "python.v1b.wasm": "c513f508add957fdeb1305eac6a5b0195355b6f1f32fb6459a62c74c8465ad9e",
  "python315.zip": "17e3a3c049c5045ab54fbe78d717549343067b30202e85e5146fdb33e52276e2",
  "bun.in.wasm": "5763103cd326596207b91b7e4ef861c61a3fb74890021c146ec25e286fdfe95b",
  "bun.v1b.wasm": "040179996efc000696608eb9d21d363c048603aa739fe51b7fe1a6b897feb13b",
  "hosts/bun-project.ts": "2e8e89e0aedc90adaece1d899c08af285a70f0492f786b6d49367c193f961b4d",
  "hosts/host-w1.ts": "45c3087bbf9fe113c87f816f272db7be041fe81a6c1d7cc00804a327b0ae8b58",
  "hosts/index.ts": "989179bc81c994609b9768cb08f7c7fc5c95fd4d581601d2e9a5b43f42edef0a",
  "hosts/readdir.ts": "4d8c5f27d6dfbaca8c6d0355786d92a00ef8d23c4acf9579bcfa470c2b892eaf",
  "hosts/spike-host.ts": "943fdfa195933cdaef29b742ec973cbc5aa48ae4f958a16f7323bc1f3c0c9cff",
  "hosts/wasm-sections.ts": "edc334ba4ea65d74bbe51b1a9ec9798017996d78717a7d676e804d49e97bd40d",
}

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

export function request(job: Job, program: Program, corpus: string, output: string) {
  const host = resolve(corpus, "hosts/index.ts")
  const files: Record<string, string> = { transform: resolve(output, program + ".transform.wasm") }
  const report = JSON.parse(readFileSync(resolve(output, program + ".json"), "utf8"))
  const verify = (key: string, expected: string) => {
    if (digest(readFileSync(key)) !== expected) throw new Error("Digest mismatch for " + key)
    return key
  }
  verify(files.transform!, report.transform.sha256)
  if (job === Job.compile) {
    files.plain = verify(resolve(output, program + ".plain.wasm"), report.plain.sha256)
    return { job, program, files, host }
  }
  const fixture = (key: string) => verify(resolve(corpus, key), references[key]!)
  for (const key of Object.keys(references)) {
    if (key.startsWith("hosts/")) fixture(key)
  }
  if (report.input !== references[program + ".in.wasm"])
    throw new Error("Expected the 2c transform input")
  // The 2c bun stand-in bypasses interrupt instrumentation in all three arms.
  if (program === Program.bun) {
    files.transform = verify(resolve(output, program + ".fork.wasm"), report.forkOnly.sha256)
  }
  files.v0 = fixture(program === Program.bun ? "bun.in.wasm" : program + ".v0.wasm")
  files.v1b = fixture(program + ".v1b.wasm")
  if (program === Program.python) files["python315.zip"] = fixture("python315.zip")
  return { job, program, files, host }
}
