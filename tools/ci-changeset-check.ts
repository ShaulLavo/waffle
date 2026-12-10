import { YAML } from "bun";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
  programToolSources,
  programToolsDestination,
  programToolsSourceDirectory,
} from "../packages/waffle/tooling/program-tools-package.ts";

// A pull request that changes a file a public package publishes must add a changeset naming that
// package, or an empty changeset (`bunx changeset --empty`) that records the change needs no
// release. The published set comes from `bun pm pack --dry-run`, the packer the release uses, run
// on each revision's tracked tree, so `files`, `.npmignore` and Bun's always-included entries
// decide it rather than a list kept here. Repository files a package's prepare step copies into
// it, such as the runtime's program tools, are placed where prepare puts them, and a change to the
// source counts as a change to the published copy. docs/development.md documents the rule.

const ChangeStatus = { added: "A", deleted: "D", modified: "M" } as const;
const changesetDirectory = ".changeset";
const changesetReadme = ".changeset/README.md";
const frontmatterFence = "---";
const manifestName = "package.json";
/** Files whose contents decide what Bun packs; every other materialized file stays empty. */
const rootPackRuleFiles = [manifestName, ".npmignore", ".gitignore"] as const;
const packRuleFiles = new Set<string>(rootPackRuleFiles);
const workspaceGlobSuffix = "/*";
const packedLine = /^packed \S+ (.+)$/;
const packedTotal = /^Total files: (\d+)$/;
const blobEntry = /^\d+ blob [0-9a-f]+\t(.+)$/;

/** A path in the package tree, with the repository file it is copied from when it is a copy. */
export type ChangedFile = { status: string; path: string; source?: string };
/** Repository files a package's prepare step copies into the package before it is packed. */
export type PackageCopy = {
  /** Package directory, relative to the repository root. */
  directory: string;
  /** Directory inside the package that receives the copies. */
  destination: string;
  /** Repository directory the files come from. */
  source: string;
  files: readonly string[];
};
export type CheckOptions = { copies?: readonly PackageCopy[] };
export type MissingChangeset = { name: string; directory: string; files: string[] };
export type ChangesetCheck = {
  /** An added empty changeset declared that the pull request releases nothing. */
  optedOut: boolean;
  missing: MissingChangeset[];
};
type PublicPackage = { name: string; directory: string };

/** What `packageProgramTools` copies into the runtime during prepare. */
export const packageCopies: readonly PackageCopy[] = [
  {
    directory: "packages/waffle",
    destination: programToolsDestination,
    source: programToolsSourceDirectory,
    files: programToolSources,
  },
];
type Manifest = { name?: unknown; private?: unknown; workspaces?: unknown; version?: unknown };

function git(repository: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: repository,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

function show(repository: string, revision: string, path: string): string {
  return git(repository, ["show", `${revision}:${path}`]);
}

function exists(repository: string, revision: string, path: string): boolean {
  return git(repository, ["ls-tree", "--name-only", revision, "--", path]).trim() === path;
}

function readManifest(repository: string, revision: string, path: string): Manifest {
  return JSON.parse(show(repository, revision, path)) as Manifest;
}

function changedFiles(repository: string, base: string, head: string): ChangedFile[] {
  const fields = git(repository, ["diff", "--name-status", "--no-renames", "-z", base, head])
    .split("\0")
    .filter(Boolean);
  const files: ChangedFile[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [status, path] = fields.slice(index, index + 2);
    if (status !== undefined && path !== undefined) files.push({ status, path });
  }
  return files;
}

function copyTarget(copy: PackageCopy, file: string): string {
  return posix.join(copy.directory, copy.destination, file);
}

/** Adds each changed copy source again under the path its copy takes in the package. */
function withCopies(changes: readonly ChangedFile[], copies: readonly PackageCopy[]) {
  const targets = new Map<string, string>();
  for (const copy of copies)
    for (const file of copy.files)
      targets.set(posix.join(copy.source, file), copyTarget(copy, file));
  return changes.concat(
    changes.flatMap((change) => {
      const target = targets.get(change.path);
      return target === undefined ? [] : [{ ...change, path: target, source: change.path }];
    }),
  );
}

function workspaceDirectories(repository: string, revision: string): string[] {
  const { workspaces } = readManifest(repository, revision, manifestName);
  if (!Array.isArray(workspaces)) return [];
  return workspaces.flatMap((pattern: unknown) => {
    if (typeof pattern !== "string" || !pattern.endsWith(workspaceGlobSuffix))
      throw new Error(`unsupported workspace pattern ${JSON.stringify(pattern)}`);
    const parent = pattern.slice(0, -workspaceGlobSuffix.length);
    return git(repository, ["ls-tree", "-d", "--name-only", revision, `${parent}/`])
      .split("\n")
      .filter(Boolean);
  });
}

/** Workspace packages that publish: every workspace manifest not marked private. */
export function publicPackages(repository: string, revision: string): PublicPackage[] {
  const packages: PublicPackage[] = [];
  for (const directory of workspaceDirectories(repository, revision)) {
    const path = posix.join(directory, manifestName);
    if (!exists(repository, revision, path)) continue;
    const manifest = readManifest(repository, revision, path);
    if (manifest.private === true || typeof manifest.name !== "string") continue;
    packages.push({ name: manifest.name, directory });
  }
  return packages;
}

/** Package names an added changeset releases, or null for an empty changeset. */
export function changesetPackages(source: string): Set<string> | null {
  const lines = source.split(/\r?\n/);
  if (lines[0] !== frontmatterFence) throw new Error("changeset does not start with ---");
  const end = lines.indexOf(frontmatterFence, 1);
  if (end < 0) throw new Error("changeset frontmatter has no closing ---");
  const releases: unknown = YAML.parse(lines.slice(1, end).join("\n"));
  if (releases === null || releases === undefined) return null;
  if (typeof releases !== "object" || Array.isArray(releases))
    throw new Error("changeset frontmatter is not a package map");
  const names = Object.keys(releases);
  return names.length === 0 ? null : new Set(names);
}

function isChangeset(path: string): boolean {
  return dirname(path) === changesetDirectory && path.endsWith(".md") && path !== changesetReadme;
}

/**
 * Writes the revision's tracked package trees and prepare's copies as empty files; only the pack
 * rule files keep their contents.
 */
function materialize(
  repository: string,
  revision: string,
  packages: readonly PublicPackage[],
  copies: readonly PackageCopy[],
) {
  const root = mkdtempSync(join(tmpdir(), "changeset-check-"));
  const write = (path: string, contents: string) => {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  };
  for (const path of rootPackRuleFiles)
    if (exists(repository, revision, path)) write(path, show(repository, revision, path));
  const listing = git(
    repository,
    ["ls-tree", "-r", revision, "--"].concat(packages.map((entry) => entry.directory)),
  );
  for (const line of listing.split("\n")) {
    const path = blobEntry.exec(line)?.[1];
    if (path === undefined) continue;
    write(path, packRuleFiles.has(basename(path)) ? show(repository, revision, path) : "");
  }
  const directories = new Set(packages.map((entry) => entry.directory));
  for (const copy of copies.filter((entry) => directories.has(entry.directory)))
    for (const file of copy.files)
      if (exists(repository, revision, posix.join(copy.source, file)))
        write(copyTarget(copy, file), "");
  return root;
}

function packedFiles(directory: string): Set<string> {
  const output = execFileSync(process.execPath, ["pm", "pack", "--dry-run", "--ignore-scripts"], {
    cwd: directory,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = output.split("\n").map((line) => line.trim());
  const files = new Set(lines.flatMap((line) => packedLine.exec(line)?.[1] ?? []));
  const total = lines.map((line) => packedTotal.exec(line)?.[1]).find(Boolean);
  if (total === undefined || Number(total) !== files.size)
    throw new Error(`could not read the packed file list in ${directory}:\n${output}`);
  return files;
}

/**
 * Published package-relative paths at a revision, by package directory. A package that is not
 * public at the revision, such as one the pull request adds, publishes nothing there.
 */
function publishedAt(
  repository: string,
  revision: string,
  all: readonly PublicPackage[],
  wanted: readonly PublicPackage[],
  copies: readonly PackageCopy[],
): Map<string, Set<string>> {
  const root = materialize(repository, revision, all, copies);
  const present = new Set(all.map((entry) => entry.directory));
  try {
    return new Map(
      wanted.map((entry) => [
        entry.directory,
        present.has(entry.directory) ? packedFiles(join(root, entry.directory)) : new Set<string>(),
      ]),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** True when a manifest edit only moves `version`, which `changeset version` itself writes. */
function versionOnlyManifest(repository: string, base: string, head: string, path: string) {
  const withoutVersion = (revision: string) => {
    const manifest = readManifest(repository, revision, path);
    delete manifest.version;
    return JSON.stringify(manifest);
  };
  return withoutVersion(base) === withoutVersion(head);
}

function releasedNames(repository: string, head: string, changes: readonly ChangedFile[]) {
  const names = new Set<string>();
  for (const change of changes) {
    if (change.status !== ChangeStatus.added || !isChangeset(change.path)) continue;
    const packages = changesetPackages(show(repository, head, change.path));
    if (packages === null) return null;
    for (const name of packages) names.add(name);
  }
  return names;
}

type PublishedSets = { base?: ReadonlySet<string>; head?: ReadonlySet<string> };

function isPublished(change: ChangedFile, relative: string, published: PublishedSets): boolean {
  if (change.status !== ChangeStatus.added && published.base?.has(relative)) return true;
  return change.status !== ChangeStatus.deleted && published.head?.has(relative) === true;
}

function needsChangeset(
  repository: string,
  base: string,
  head: string,
  entry: PublicPackage,
  change: ChangedFile,
  published: PublishedSets,
): boolean {
  const relative = change.path.slice(entry.directory.length + 1);
  if (!isPublished(change, relative, published)) return false;
  if (relative !== manifestName || change.status !== ChangeStatus.modified) return true;
  return !versionOnlyManifest(repository, base, head, change.path);
}

/** Checks the changes from the merge base of `base` and `head` to `head`. */
export function checkChangesets(
  repository: string,
  base: string,
  head: string,
  options: CheckOptions = {},
): ChangesetCheck {
  const copies = options.copies ?? packageCopies;
  const mergeBase = git(repository, ["merge-base", base, head]).trim();
  const changes = withCopies(changedFiles(repository, mergeBase, head), copies);
  const released = releasedNames(repository, head, changes);
  if (released === null) return { optedOut: true, missing: [] };
  const all = publicPackages(repository, head);
  const touched = (entry: PublicPackage) =>
    changes.filter((change) => change.path.startsWith(`${entry.directory}/`));
  const unreleased = all.filter((entry) => !released.has(entry.name) && touched(entry).length > 0);
  if (unreleased.length === 0) return { optedOut: false, missing: [] };
  const before = publishedAt(
    repository,
    mergeBase,
    publicPackages(repository, mergeBase),
    unreleased,
    copies,
  );
  const after = publishedAt(repository, head, all, unreleased, copies);
  const missing: MissingChangeset[] = [];
  for (const entry of unreleased) {
    const published = { base: before.get(entry.directory), head: after.get(entry.directory) };
    const files = touched(entry)
      .filter((change) => needsChangeset(repository, mergeBase, head, entry, change, published))
      .map((change) =>
        change.source === undefined
          ? change.path
          : `${change.source} (published as ${change.path})`,
      );
    if (files.length > 0) missing.push({ name: entry.name, directory: entry.directory, files });
  }
  return { optedOut: false, missing };
}

export function failureMessage(missing: readonly MissingChangeset[]): string {
  const lines = ["This pull request changes published package files without a changeset:", ""];
  for (const entry of missing) {
    lines.push(`  ${entry.name} (${entry.directory})`);
    for (const file of entry.files) lines.push(`    ${file}`);
  }
  const example = missing.map((entry) => `     "${entry.name}": patch`);
  return lines
    .concat(
      [
        "",
        "Fix it one of two ways:",
        "  1. Add a changeset that names each package above and says what changed for its users.",
        "     Run `bunx changeset`, or add .changeset/<name>.md:",
        "     ---",
      ],
      example,
      [
        "     ---",
        "     What changed, written for the release notes.",
        "  2. If the change releases nothing a user could notice, add an empty changeset:",
        "     run `bunx changeset --empty`, which writes a file holding only `---` and `---`.",
        "",
        "docs/development.md#changesets explains the rule.",
      ],
    )
    .join("\n");
}

function main(args: readonly string[]): number {
  const [base, head] = args;
  if (!base || !head) {
    console.error("Usage: bun tools/ci-changeset-check.ts <base-revision> <head-revision>");
    return 2;
  }
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const result = checkChangesets(repository, base, head);
  if (result.optedOut) {
    console.log("An empty changeset marks this pull request as releasing nothing.");
    return 0;
  }
  if (result.missing.length > 0) {
    console.error(failureMessage(result.missing));
    return 1;
  }
  console.log("Every changed published package file is covered by a changeset.");
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
