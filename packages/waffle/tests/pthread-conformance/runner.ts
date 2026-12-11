import { buildFixtures } from "./build.js"
import { browsers, bunResults } from "./matrix.js"

const args = process.argv.slice(2)
const bunOnly = args.length === 1 && args[0] === "--bun"
if (args.length && !bunOnly) throw new Error("usage: bun runner.ts [--bun]")

const fixtures = await buildFixtures()
const failures = await bunResults(fixtures)
if (!bunOnly) failures.push(...(await browsers(fixtures)))
if (failures.length) throw new Error(failures.join("\n"))
