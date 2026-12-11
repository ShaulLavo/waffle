import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import assert from "node:assert/strict"
import { createRuntime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import { packProgramPackage, readPackedProgram } from "../../../tools/program-package.ts"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/findutils")
const workerUrl = new URL("../../waffle/browser/preview1-worker.ts", import.meta.url)

function scratchBase(): string {
  const base = resolve(process.env.PROGRAM_CONSUMER_SCRATCH ?? tmpdir())
  mkdirSync(base, { recursive: true })
  return base
}

async function loadPackedFindutils(archive: string, extractDir: string): Promise<ProgramPackage> {
  execFileSync("tar", ["-xzf", archive, "-C", extractDir], { stdio: "pipe" })
  const find = await readPackedProgram(extractDir, "find")
  const xargs = await readPackedProgram(extractDir, "xargs")
  return {
    name: "findutils-packed",
    programs: [
      {
        path: "/usr/bin/find",
        aliases: ["/bin/find"],
        prepared: find.prepared,
        source: async () => find.bytes,
      },
      {
        path: "/usr/bin/xargs",
        aliases: ["/bin/xargs"],
        prepared: xargs.prepared,
        source: async () => xargs.bytes,
      },
    ],
  }
}

/**
 * Runs `verify` against packed find and xargs, plus `extra` packages, on a memory-backed runtime.
 * `FINDUTILS_PACKAGE_ARCHIVE` names a packed archive; without it the package is packed here.
 */
export async function withPackedFindutils(
  label: string,
  verify: (session: FamilyAcceptanceSession) => Promise<void>,
  extra: readonly ProgramPackage[] = [],
): Promise<void> {
  const archive = process.env.FINDUTILS_PACKAGE_ARCHIVE ?? packProgramPackage(packageRoot)
  const scratch = mkdtempSync(resolve(scratchBase(), `waffle-findutils-${label}-`))
  try {
    const runtime = createRuntime({
      workers: { fs: new URL("../../waffle/browser/fs-worker.ts", import.meta.url) },
      filesystem: {
        storage: "memory",
      },
    })
    try {
      const packages = [await loadPackedFindutils(archive, scratch)].concat(extra)
      await withProgramAcceptance({ runtime, workerUrl, packages }, verify)
    } finally {
      await runtime.dispose()
    }
    assert.equal(runtime.disposed, true)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
