import { parseDiffHunks, type ChangedFile } from "./codequality-changes.ts";
import { ownerScriptKind } from "./codequality-owners.ts";
import type { Report } from "./codequality-report.ts";

type ReadGit = (args: string[]) => Promise<string>;

export interface SourceContext {
  repositoryUrl?: string;
  baseRevision: string;
  currentRevision?: string;
}

export interface GitComparison {
  mergeBase: string;
  files: ChangedFile[];
  sources: SourceContext;
}

function repositoryUrl(remote: string): string | undefined {
  const match =
    /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)\/?$/.exec(
      remote.trim(),
    );
  if (!match) return undefined;
  return `https://github.com/${match[1]}/${match[2]?.replace(/\.git$/, "")}`;
}

function nulRecords(text: string): string[] {
  if (!text) return [];
  if (!text.endsWith("\0")) throw new Error("Incomplete git path records");
  const records = text.slice(0, -1).split("\0");
  if (records.some((record) => !record)) throw new Error("Empty git path record");
  return records;
}

// Git emits a type change (for example symlink to file) as separate deletion and addition patches.
const trackedStatus: Record<string, ChangedFile["status"]> = {
  A: "added",
  D: "deleted",
  T: "replaced",
};

function changedFiles(tracked: string, untracked: string): ChangedFile[] {
  const fields = nulRecords(tracked);
  if (fields.length % 2 !== 0) throw new Error("Incomplete git change record");
  const files = new Map<string, ChangedFile>();
  for (let index = 0; index < fields.length; index += 2) {
    const status = fields[index];
    const path = fields[index + 1];
    if (!path || !status || !["A", "D", "M", "T"].includes(status)) {
      throw new Error("Unsupported git change record; resolve conflicts before comparing");
    }
    files.set(path, { path, status: trackedStatus[status] ?? "modified" });
  }
  for (const path of nulRecords(untracked)) {
    // A path deleted from the index and recreated in the working tree exists on both sides.
    const status = files.get(path)?.status === "deleted" ? "replaced" : "untracked";
    files.set(path, { path, status });
  }
  return Array.from(files.values()).sort((left, right) =>
    left.path < right.path ? -1 : Number(left.path > right.path),
  );
}

/** Read before creating the temporary base checkout, which may live inside the caller's TMPDIR. */
export async function readGitComparison(git: ReadGit, ref: string): Promise<GitComparison> {
  const revision = await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  const mergeBase = (await git(["merge-base", "HEAD", revision.trim()])).trim();
  const [tracked, untracked, status, head, remote] = await Promise.all([
    git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-status",
      "-z",
      mergeBase,
      "--",
    ]),
    git(["ls-files", "--others", "--exclude-standard", "-z"]),
    git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    git(["rev-parse", "HEAD"]),
    git(["config", "--default", "", "--get", "remote.origin.url"]),
  ]);
  return {
    mergeBase,
    files: changedFiles(tracked, untracked),
    sources: {
      repositoryUrl: repositoryUrl(remote),
      baseRevision: mergeBase,
      currentRevision: status ? undefined : head.trim(),
    },
  };
}

type ReadSource = (path: string) => Promise<string>;

/**
 * Read each measured modified file's hunks and, where owners can be parsed, both revisions' text.
 * Each side's text comes from the checkout cccc scanned, so both share its lines.
 */
export async function readLineMaps(
  git: ReadGit,
  readBase: ReadSource,
  readCurrent: ReadSource,
  comparison: GitComparison,
  current: Report,
  base: Report,
): Promise<ChangedFile[]> {
  const measured = new Set(
    current.files
      .concat(base.files)
      .filter((file) => file.functions.length > 0)
      .map((file) => file.path.replace(/^(?:\.\/)+/, "")),
  );
  const files: ChangedFile[] = [];
  for (const file of comparison.files) {
    if (file.status !== "modified" || !measured.has(file.path)) {
      files.push(file);
      continue;
    }
    const patch = await git([
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--text",
      "--unified=0",
      "--inter-hunk-context=0",
      comparison.mergeBase,
      "--",
      file.path,
    ]);
    const hunks = parseDiffHunks(patch);
    if (ownerScriptKind(file.path) === undefined) {
      files.push({ ...file, hunks });
      continue;
    }
    const [baseSource, currentSource] = await Promise.all([
      readBase(file.path),
      readCurrent(file.path),
    ]);
    files.push({ ...file, hunks, sources: { base: baseSource, current: currentSource } });
  }
  return files;
}
