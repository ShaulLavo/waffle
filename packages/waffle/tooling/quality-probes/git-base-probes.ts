// The owners check reading its comparison base through Git instead of `--base-map`.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mustPass, ownersMustFail, ownersMustPass, realMap, withEnv } from "./harness.ts";
import { seededMap, type ProbeWorkspace } from "./workspace.ts";

// The Git-backed comparison probes use a disposable repository inside the probe directory, with
// a fixed identity and no user or system configuration, so they need nothing from the checkout:
// not its history, its depth or its Git identity, and they add no objects to it.
function fixtureEnv(directory: string): Record<string, string> {
  return {
    GIT_DIR: join(directory, "base.git"),
    GIT_INDEX_FILE: join(directory, "base.index"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Quality Probe",
    GIT_AUTHOR_EMAIL: "probe@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Quality Probe",
    GIT_COMMITTER_EMAIL: "probe@example.invalid",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
}

function fixtureGit(directory: string, args: string[], stdin?: string): string {
  const result = Bun.spawnSync(["git"].concat(args), {
    cwd: directory,
    env: { ...process.env, ...fixtureEnv(directory) },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A fixture commit whose tree holds `owners.md` at its path, or only a placeholder file. */
function fixtureCommit(directory: string, map: string | undefined): string {
  fixtureGit(directory, ["read-tree", "--empty"]);
  const path = map === undefined ? "README.md" : "docs/architecture/owners.md";
  const blob = fixtureGit(
    directory,
    ["hash-object", "-w", "--stdin"],
    map ?? "No owners map yet.\n",
  );
  fixtureGit(directory, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
  return fixtureGit(directory, [
    "commit-tree",
    fixtureGit(directory, ["write-tree"]),
    "-m",
    "quality probe base",
  ]);
}

/** The comparison base read through Git, the path the gate takes without `--base-map`. */
export async function gitBaseProbes(workspace: ProbeWorkspace): Promise<void> {
  const { directory } = workspace;
  fixtureGit(directory, ["init", "--quiet", "--bare", join(directory, "base.git")]);
  const env = fixtureEnv(directory);
  const processEnv = withEnv(env);
  await ownersMustFail(
    "a comparison base ref that does not exist",
    { baseRef: "refs/quality-probe/missing", env: processEnv },
    "comparison base refs/quality-probe/missing is not a commit",
  );
  // An exemptions row with one cell instead of three.
  const broken = await readFile(
    await seededMap(workspace, { "Retired import exemptions": "| `proc/abi.ts` |" }),
    "utf8",
  );
  await ownersMustFail(
    "a comparison base map that does not parse",
    { baseRef: fixtureCommit(directory, broken), env: processEnv },
    "does not parse",
  );
  // Subprocess case whose success requires the fixture GIT_DIR (this commit only exists there).
  await mustPass(
    "a comparison base commit without the map",
    ["check:owners", "--base-ref", fixtureCommit(directory, undefined)],
    "",
    env,
  );
  const base = fixtureCommit(directory, await readFile(realMap, "utf8"));
  await ownersMustPass("a comparison base with today's map", { baseRef: base, env: processEnv });
  fixtureGit(directory, ["update-ref", "HEAD", base]);
  fixtureGit(directory, ["update-ref", "refs/remotes/origin/main", base]);
  const defaultBaseOverrides = { ...env, GITHUB_BASE_REF: "", GITHUB_ACTIONS: "" };
  await mustPass(
    "the default Git comparison base through the CLI",
    ["check:owners"],
    "",
    defaultBaseOverrides,
  );
  await ownersMustPass("the default Git comparison base in-process", {
    env: withEnv(defaultBaseOverrides),
  });
  const recorded = await seededMap(workspace, {
    "Known violations": "| `proc/abi.ts imports proc/table.ts` | `tty-owner` |",
  });
  await ownersMustFail(
    "a known violation added against the Git comparison base",
    { mapPath: recorded, baseRef: base, env: processEnv },
    "known violations may only shrink; added: proc/abi.ts imports proc/table.ts",
  );
}
