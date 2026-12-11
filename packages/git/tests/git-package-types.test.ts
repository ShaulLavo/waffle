import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const packageRoot = resolve(import.meta.dir, "..")

function run(command: string, args: readonly string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" })
  if (result.error) throw result.error
  return result
}

const consumer = `import { installGit, type GitInstallation } from "@waffle-os/git";
import { installGitProgram } from "@waffle-os/git/program";
import type { Runtime } from "@waffle-os/runtime";

export async function status(runtime: Runtime): Promise<number> {
  const git: GitInstallation = await installGit(runtime);
  const code: number = await git.run({ argv: ["status"], cwd: "/", stdout() {}, stderr() {} });
  await git.dispose();
  return code;
}

export const program = installGitProgram;
`

const tsconfig = {
  compilerOptions: {
    target: "ESNext",
    module: "ESNext",
    moduleResolution: "Bundler",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    lib: ["ESNext", "DOM"],
    types: [],
  },
  include: ["index.ts"],
}

// The tarball installs no dependencies of its own: its bundles carry them. A consumer that
// installs it with the runtime it borrows must still typecheck against it.
test("a consumer of the packed package typechecks with only the runtime installed", () => {
  expect(existsSync(join(packageRoot, "dist/git-command.d.ts"))).toBe(true)
  const scratch = mkdtempSync(join(tmpdir(), "waffle-git-types-"))
  try {
    const packed = run(
      "bun",
      ["pm", "pack", "--ignore-scripts", "--destination", scratch],
      packageRoot,
    )
    expect(packed.status).toBe(0)
    const tarball = readdirSync(scratch).find((name) => name.endsWith(".tgz"))
    if (!tarball) throw new Error("bun pm pack wrote no tarball")
    const installed = join(scratch, "consumer/node_modules/@waffle-os/git")
    mkdirSync(installed, { recursive: true })
    expect(
      run("tar", ["-xzf", join(scratch, tarball), "-C", installed, "--strip-components=1"], scratch)
        .status,
    ).toBe(0)
    symlinkSync(
      resolve(packageRoot, "../waffle"),
      join(scratch, "consumer/node_modules/@waffle-os/runtime"),
    )
    writeFileSync(join(scratch, "consumer/index.ts"), consumer)
    writeFileSync(join(scratch, "consumer/tsconfig.json"), JSON.stringify(tsconfig))
    const checked = run(
      join(packageRoot, "node_modules/.bin/tsc"),
      ["-p", "."],
      join(scratch, "consumer"),
    )
    expect(checked.stdout + checked.stderr).toBe("")
    expect(checked.status).toBe(0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
