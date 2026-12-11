import { build } from "esbuild"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { patchGitSource } from "./patch-git-source.ts"

const banner = { js: "/*! @waffle-os/git, GPL-2.0-only. See LICENSE and NOTICE in the package. */" }

/** Ship the patched dependency inside the lazy JS asset, including in npm tarballs. */
export async function buildGit() {
  patchGitSource()
  const bundle = await build({
    entryPoints: ["src/git-command.ts"],
    outfile: "dist/git-command.js",
    bundle: true,
    minify: true,
    platform: "browser",
    // Dependencies such as safe-buffer require the Node built-in; resolve it from this package's
    // own `buffer` dependency, not from wherever the installer happened to place theirs.
    alias: { buffer: "buffer" },
    format: "esm",
    target: "es2024",
    metafile: true,
    banner,
  })
  // The `git` program: same backend, process stdio and the interpreter's node:fs (Waffle's FS under Bun).
  const program = await build({
    entryPoints: ["src/cli.ts"],
    outfile: "dist/git-cli.js",
    bundle: true,
    minify: true,
    platform: "node",
    mainFields: ["module", "main"],
    format: "esm",
    target: "es2024",
    metafile: true,
    banner,
  })
  const inputs = new Set(
    Object.keys(bundle.metafile.inputs).concat(Object.keys(program.metafile.inputs)),
  )
  await mkdir(".build", { recursive: true })
  await writeFile(".build/git-inputs.json", JSON.stringify(Array.from(inputs)))
  // Declared from the public types alone, so a consumer's type check never reaches isomorphic-git
  // or diff, which are bundled rather than installed.
  await writeFile(
    "dist/git-command.d.ts",
    'import type { RunGit } from "../src/git-types";\nexport declare const runGit: RunGit;\n',
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildGit()
