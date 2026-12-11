// The probe runner: interrupt handling, gate subprocesses and outcome assertions shared by every
// probe family.
import { join } from "node:path"
import { retireCommandGroup } from "../../scripts/owned-command.ts"
import { checkOwners, createOwnersSession, type CheckOwnersOptions } from "../owners/check.ts"

/** The `packages/waffle` directory every gate runs in. */
export const root = join(import.meta.dir, "../..")
export const repository = join(root, "../..")
export const realMap = join(repository, "docs", "architecture", "owners.md")
export const realManifest = join(root, "package.json")

const gateTimeoutMs = 120_000
const stopped = new AbortController()

/** Aborts the running gate and fails the next probe step. */
export const stopProbes = () => stopped.abort()

export function checkStopped(): void {
  if (stopped.signal.aborted) throw new Error("Quality probes interrupted")
}

/** The child's exit code, once its detached command group is retired, whether it exited or not. */
async function exitRetiringGroup(child: Bun.Subprocess): Promise<number> {
  try {
    return await child.exited
  } finally {
    await retireCommandGroup(child.pid)
  }
}

async function runGate(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exit: number; output: string }> {
  checkStopped()
  const childEnv: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1", ...env }
  delete childEnv.STANDARDS_REPORT_DIR
  const child = Bun.spawn([process.execPath, "run"].concat(args), {
    cwd: root,
    detached: true,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.any([AbortSignal.timeout(gateTimeoutMs), stopped.signal]),
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    exitRetiringGroup(child),
  ])
  checkStopped()
  return { exit, output: stdout + stderr }
}

/** Shared content-verified parse reuse for every in-process owners check. */
export const ownersSession = createOwnersSession()

export function withEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides }
}

function assertOutcome(
  outcome: "failing" | "passing",
  label: string,
  exit: number,
  output: string,
  evidence: string,
): void {
  if ((exit === 0) !== (outcome === "passing") || !output.includes(evidence))
    throw new Error(`${label}: expected a ${outcome} gate mentioning ${evidence}\n${output}`)
  console.log(`PASS quality probe: ${label}`)
}

/** Runs a CLI gate subprocess and requires the expected outcome with `evidence` in its output. */
async function expectGate(
  outcome: "failing" | "passing",
  label: string,
  args: string[],
  evidence: string,
  env: Record<string, string>,
): Promise<void> {
  const { exit, output } = await runGate(args, env)
  assertOutcome(outcome, label, exit, output, evidence)
}

/** Runs `checkOwners` in-process with typed options and shared content-verified parse reuse. */
async function expectOwners(
  outcome: "failing" | "passing",
  label: string,
  options: CheckOwnersOptions,
  evidence = "",
): Promise<void> {
  checkStopped()
  const { exit, output } = await checkOwners({ ...options, session: ownersSession })
  checkStopped()
  assertOutcome(outcome, label, exit, output, evidence)
}

export const mustFail = (
  label: string,
  args: string[],
  evidence: string,
  env: Record<string, string> = {},
) => expectGate("failing", label, args, evidence, env)

export const mustPass = (
  label: string,
  args: string[],
  evidence = "",
  env: Record<string, string> = {},
) => expectGate("passing", label, args, evidence, env)

export const ownersMustFail = (label: string, options: CheckOwnersOptions, evidence: string) =>
  expectOwners("failing", label, options, evidence)

export const ownersMustPass = (label: string, options: CheckOwnersOptions = {}, evidence = "") =>
  expectOwners("passing", label, options, evidence)

export function ownersOptions(mapPath: string, baseMapPath = mapPath): CheckOwnersOptions {
  return { mapPath, baseMapPath }
}

/** The owners check against `map`, compared with `base` instead of the merge-base map. */
export function ownersCheck(map: string, base = map): string[] {
  return ["check:owners", "--map", map, "--base-map", base]
}
