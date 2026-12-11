import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

/** The remote CI fetches the pull request's base branch from. */
const REMOTE = "origin"
/** A pull request's merge commit has the base, then the pull request's head, as its parents. */
const MERGE_PARENTS = 2
const BASE_PARENT = 0
const HEAD_PARENT = 1

/** The part of a `pull_request` event payload (`GITHUB_EVENT_PATH`) this reads. */
interface PullRequestEvent {
  readonly pull_request?: { readonly head?: { readonly sha?: unknown } }
}

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const childEnv =
    env.PATH === undefined && process.env.PATH ? { ...env, PATH: process.env.PATH } : env
  return execFileSync("git", args, {
    cwd,
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

/** The pull request's head commit from the event payload, when the payload names one. */
function pullRequestHead(env: NodeJS.ProcessEnv): string | undefined {
  if (!env.GITHUB_EVENT_PATH) return undefined
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as PullRequestEvent
    const sha = event.pull_request?.head?.sha
    return typeof sha === "string" && sha ? sha : undefined
  } catch {
    return undefined
  }
}

/** HEAD's commit and its parents, or nothing when HEAD can't be read. */
function headAndParents(cwd: string, env: NodeJS.ProcessEnv): string[] {
  try {
    return git(cwd, ["rev-list", "--parents", "--max-count=1", "HEAD"], env).split(" ")
  } catch {
    return []
  }
}

/**
 * The base commit CI merged the pull request into, when HEAD is that merge: a commit with two
 * parents that is `GITHUB_SHA` and whose second parent is the pull request's head, for whichever
 * of the two the environment names.
 */
function mergedIntoBase(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const [commit, ...parents] = headAndParents(cwd, env)
  if (parents.length !== MERGE_PARENTS) return undefined
  const head = pullRequestHead(env)
  if (!head && !env.GITHUB_SHA) return undefined
  if (head && parents[HEAD_PARENT] !== head) return undefined
  if (env.GITHUB_SHA && commit !== env.GITHUB_SHA) return undefined
  return parents[BASE_PARENT]
}

/**
 * Pull requests compare with the base commit CI merged them into, not the base branch's tip,
 * which can move while the check runs. When HEAD is not that merge commit, they compare with its
 * merge base with the base branch CI fetches before quality runs. Other CI runs check an
 * already-pushed commit, which has no base to shrink from, so they compare with HEAD. Local runs
 * compare with the merge base with origin/main.
 */
export function resolveBaseRef(cwd: string, env: NodeJS.ProcessEnv): string {
  if (env.GITHUB_BASE_REF) {
    const merged = mergedIntoBase(cwd, env)
    if (merged) return merged
    return mergeBase(cwd, `${REMOTE}/${env.GITHUB_BASE_REF}`, env)
  }
  if (env.GITHUB_ACTIONS === "true") return "HEAD"
  return mergeBase(cwd, `${REMOTE}/main`, env)
}

function mergeBase(cwd: string, base: string, env: NodeJS.ProcessEnv): string {
  try {
    return git(cwd, ["merge-base", "HEAD", base], env)
  } catch {
    throw new Error(`Unable to resolve the owners baseline merge base with ${base}`)
  }
}
