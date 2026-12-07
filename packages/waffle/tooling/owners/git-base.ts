import { execFileSync } from "node:child_process";

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const childEnv =
    env.PATH === undefined && process.env.PATH ? { ...env, PATH: process.env.PATH } : env;
  return execFileSync("git", args, {
    cwd,
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Pull requests compare with the base branch tip that CI fetches before quality runs. Other CI
 * runs check an already-pushed commit, which has no base to shrink from, so they compare with
 * HEAD. Local runs compare with the merge base with origin/main.
 */
export function resolveBaseRef(cwd: string, env: NodeJS.ProcessEnv): string {
  if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
  if (env.GITHUB_ACTIONS === "true") return "HEAD";
  try {
    return git(cwd, ["merge-base", "HEAD", "origin/main"], env);
  } catch {
    throw new Error("Unable to resolve the owners baseline merge base with origin/main");
  }
}
