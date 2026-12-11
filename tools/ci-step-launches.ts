// What each step of a workflow job runs. Run steps are resolved by ci-shell-launches.ts; local
// composite actions are expanded into their steps. A job that calls a reusable workflow, a local
// action that is not composite and a shell other than bash or sh are unresolved. Remote actions
// run their own code and are outside the scan.
import { YAML } from "bun"
import { normalize } from "node:path"
import {
  DEFAULT_SHELL,
  SCANNED_SHELLS,
  scriptLaunch,
  stepDirectory,
  type Launch,
} from "./ci-shell-launches.ts"
import { isRecord, record, text, type Workspace } from "./ci-workspace.ts"

const OPTIONS_VARIABLES = /\b(?:NODE|BUN)_OPTIONS\b/
const MAX_DEPTH = 8
const LOCAL_ACTION = "./"
const ACTION_FILES = ["action.yml", "action.yaml"]
const COMPOSITE = "composite"
/** An action step's `steps.<id>` names the action's own steps, never the job's. */
const STEP_CONTEXT = /\bsteps\./g

/** One step's launch: `conditions` are the `if:` expressions, outermost first, that gate it. */
export interface StepLaunch {
  readonly index: number
  readonly name: string
  readonly conditions: readonly unknown[]
  readonly launch: Launch
}

interface StepContext {
  readonly workspace: Workspace
  readonly index: number
  readonly name: string
  readonly conditions: readonly unknown[]
  /** The default `working-directory`, before it is resolved against the workspace. */
  readonly directory: string
  readonly shell: string
  readonly tainted: string | undefined
  readonly depth: number
}

function defaultsOf(value: unknown): Record<string, unknown> {
  return isRecord(value) && isRecord(value.run) ? value.run : {}
}

function setsOptions(env: unknown): boolean {
  return isRecord(env) && Object.keys(env).some((name) => OPTIONS_VARIABLES.test(name))
}

function unresolvedLaunch(command: string, reason: string): Launch {
  return { files: [], unresolved: [{ command, reason }], setsOptions: false }
}

function single(context: StepContext, launch: Launch): StepLaunch[] {
  return [{ index: context.index, name: context.name, conditions: context.conditions, launch }]
}

/** Why a later step's bun and node commands are unresolved, once a step may have set options. */
function laterTaint(launches: readonly StepLaunch[], tainted: string | undefined) {
  if (launches.some((step) => step.launch.setsOptions)) {
    return "an earlier step sets NODE_OPTIONS or BUN_OPTIONS"
  }
  return tainted
}

/** Every run script of a job's steps, local composite actions expanded, resolved in order. */
export async function jobLaunches(
  workspace: Workspace,
  workflow: Record<string, unknown>,
  job: Record<string, unknown>,
): Promise<StepLaunch[]> {
  if (typeof job.uses === "string") {
    const launch = unresolvedLaunch(`uses: ${job.uses}`, "the job calls a reusable workflow")
    return [{ index: 0, name: job.uses, conditions: [job.if], launch }]
  }
  const defaults = { ...defaultsOf(workflow.defaults), ...defaultsOf(job.defaults) }
  const steps = Array.isArray(job.steps) ? job.steps.map(record) : []
  const launches: StepLaunch[] = []
  const jobSetsOptions = setsOptions(workflow.env) || setsOptions(job.env)
  let tainted = jobSetsOptions ? "the workflow or job sets NODE_OPTIONS or BUN_OPTIONS" : undefined
  for (const [index, step] of steps.entries()) {
    const context = {
      workspace,
      index,
      name: text(step.name) || text(step.uses),
      conditions: [step.if],
      directory: text(defaults["working-directory"]),
      shell: text(defaults.shell) || DEFAULT_SHELL,
      tainted,
      depth: 0,
    }
    const stepped = await stepLaunches(step, context)
    tainted = laterTaint(stepped, tainted)
    launches.push(...stepped)
  }
  return launches
}

async function stepLaunches(
  step: Record<string, unknown>,
  context: StepContext,
): Promise<StepLaunch[]> {
  const tainted = setsOptions(step.env)
    ? "the step sets NODE_OPTIONS or BUN_OPTIONS"
    : context.tainted
  const uses = text(step.uses)
  if (uses.startsWith(LOCAL_ACTION)) return actionLaunches(uses, { ...context, tainted })
  if (typeof step.run !== "string") return []
  const shell = text(step.shell) || context.shell
  if (!SCANNED_SHELLS.has(shell.split(" ")[0]!)) {
    const command = step.run.split("\n")[0]!
    return single(context, unresolvedLaunch(command, `the ${shell} shell is not modelled`))
  }
  const configured = text(step["working-directory"]) || context.directory
  const directory = stepDirectory(context.workspace, configured)
  const launch = await scriptLaunch(context.workspace, step.run, directory, tainted)
  if (directory === undefined) {
    launch.unresolved.push({
      command: `working-directory: ${configured}`,
      reason: "the working directory is a shell value or holds no tracked file",
    })
  }
  return single(context, launch)
}

/** A local action's steps when it is composite; any other local action is unresolved. */
async function actionLaunches(uses: string, context: StepContext): Promise<StepLaunch[]> {
  if (context.depth > MAX_DEPTH) throw new Error(`Actions nest too deeply: ${uses}`)
  const directory = normalize(uses).replace(/\/$/, "")
  const path = ACTION_FILES.map((file) => `${directory}/${file}`).find((file) =>
    context.workspace.files.has(file),
  )
  const action = path === undefined ? {} : record(YAML.parse(context.workspace.read(path)))
  const runs = isRecord(action.runs) ? action.runs : {}
  if (runs.using !== COMPOSITE || !Array.isArray(runs.steps)) {
    return single(context, unresolvedLaunch(uses, `the local action ${uses} is not composite`))
  }
  const launches: StepLaunch[] = []
  let tainted = context.tainted
  for (const inner of runs.steps.map(record)) {
    const label = text(inner.name) || text(inner.uses) || "run"
    const own = text(inner.if).replaceAll(STEP_CONTEXT, `${directory}.steps.`)
    const conditions = inner.if === undefined ? context.conditions : context.conditions.concat(own)
    const name = `${context.name} › ${label}`
    const innerContext = { ...context, name, conditions, depth: context.depth + 1, tainted }
    const stepped = await stepLaunches(inner, {
      ...innerContext,
      shell: DEFAULT_SHELL,
      directory: "",
    })
    tainted = laterTaint(stepped, tainted)
    launches.push(...stepped)
  }
  return launches
}
