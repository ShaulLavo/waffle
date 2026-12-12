import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import type { Request } from "./engine.ts"
import { session } from "./session.ts"

const { job, program, files, host }: Request = JSON.parse(process.argv[2]!)
const load = async (file: string) => new Uint8Array(await readFile(files[file]!))
const result = await session(job, program, load, pathToFileURL(host).href)
console.log(JSON.stringify({ version: process.version, result }))
