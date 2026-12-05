import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Generates NOTICE from the Git rows of docs/bun-patches.md and the sections they link to. */

const version = "v2.56.0";
const revision = "a018953688f1b10bddf91bff8747068f5f4746a4";
const packageRoot = resolve(fileURLToPath(import.meta.url), "../..");
const ledgerPath = resolve(packageRoot, "../../docs/bun-patches.md");
const noticePath = resolve(packageRoot, "NOTICE");

export interface GitAdaptation {
  /** The ledger's first column, naming the files in this package. */
  readonly files: string;
  /** Git source paths the row and its linked sections cite. */
  readonly upstream: readonly string[];
}

const header = `@waffle-os/git
Copyright (c) 2026 Shaul Lavo. Portions adapted from Git, copyright the Git authors.

This package is licensed under the GNU General Public License, version 2 only
(SPDX: GPL-2.0-only). LICENSE is Git's COPYING, copied unchanged from Git ${version}
(https://github.com/git/git, revision ${revision}).

Git is a separate program from the Waffle runtime. Waffle's MIT runtime runs it as a
process and never imports this package's source.

The in-page installGit() API in src/git.ts is different: it loads
dist/git-command.js into the embedding page and calls it there, so that page runs
GPL-2.0-only code in its own JavaScript realm. installGitProgram() from
src/program.ts installs dist/git-cli.js on the runtime's filesystem as a separate
program instead.

dist/git-command.js and dist/git-cli.js are built from src/ and the patched
isomorphic-git that scripts/patch-git-source.ts produces. None of the following can
be combined with GPL-2.0-only, so the patched isomorphic-git imports a module of
this package in place of each: its Apache-2.0 dependencies clean-git-ref and crc-32
(src/git-ref-clean.ts and src/git-crc32.ts), and the path.join its entry files copy
from ZenFS under LGPL-3.0-or-later (src/git-path.ts). The bundles contain none of
their code. The corresponding-source archive of a release holds isomorphic-git's
unmodified entry files, which the build reads and which still carry that copy and
those imports. For that copy, the archive carries the texts of LGPL-3.0 and of
GPL-3.0, whose terms LGPL-3.0 adds to, in licenses/source/, copied unchanged from
gnu.org; source-licenses/ in this package's directory of the Waffle repository holds
the same files. Notices for the npm packages the bundles contain follow this notice
in dist/git.NOTICES.txt.

Adapted Git source
------------------

Each group below rewrites behaviour from Git ${version} (revision
${revision}, GPL-2.0-only) in TypeScript and lists the
upstream paths it follows. scripts/git-notice.ts generates this list from the Git
rows of docs/bun-patches.md in the Waffle repository, which holds the full record.
`;

const upstreamPath = /^[\w.+-]+(?:\/[\w.+-]+)*\.[ch](?::[\d-]+)?$/;

function backticked(text: string): string[] {
  return Array.from(text.matchAll(/`([^`]+)`/g), (match) => match[1]!);
}

function anchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .replaceAll(" ", "-");
}

function sectionsByAnchor(lines: readonly string[]): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | undefined;
  let body: string[] = [];
  for (const line of lines.concat("## end")) {
    if (!line.startsWith("## ")) {
      body.push(line);
      continue;
    }
    if (current) sections.set(current, body.join("\n"));
    current = anchor(line.slice(3));
    body = [];
  }
  return sections;
}

function assertPinned(row: string): void {
  for (const match of row.matchAll(/Git (v[\d.]+)/g))
    assert.equal(match[1], version, `Ledger row cites Git ${match[1]}: ${row.slice(0, 80)}`);
  for (const match of row.matchAll(/Git v[\d.]+[^|`]*`([0-9a-f]{40})`/g))
    assert.equal(match[1], revision, `Ledger row cites Git revision ${match[1]}`);
}

export function gitAdaptations(ledger: string): GitAdaptation[] {
  const lines = ledger.split("\n");
  const sections = sectionsByAnchor(lines);
  const rows = lines.filter((line) => line.startsWith("| ") && /\bGit v\d/.test(line));
  return rows.map((row) => {
    assertPinned(row);
    const cells = row.split("|").map((cell) => cell.trim());
    const linked = Array.from(row.matchAll(/\(#([a-z0-9-]+)\)/g), (match) => {
      const section = sections.get(match[1]!);
      assert.ok(section !== undefined, `Ledger row links a missing section: #${match[1]}`);
      return section;
    });
    const scope = [cells.slice(2).join(" ")].concat(linked).join("\n");
    const upstream = Array.from(
      new Set(
        backticked(scope)
          .filter((token) => upstreamPath.test(token))
          .map((token) => token.replace(/:.*/, "")),
      ),
    ).sort();
    const files = cells[1]!.replaceAll("`", "").replaceAll("packages/git/", "");
    assert.ok(upstream.length > 0, `Ledger row names no Git source path: ${files}`);
    return { files, upstream };
  });
}

/** Wraps words at 84 columns, each line starting with `indent`. */
function wrap(words: readonly string[], indent: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && line.length + 1 + word.length > 84) {
      lines.push(line);
      line = "";
    }
    line = line ? `${line} ${word}` : `${indent}${word}`;
  }
  return lines.concat(line).join("\n");
}

export function renderGitNotice(ledger: string): string {
  const groups = gitAdaptations(ledger).map(
    (group) =>
      `${wrap(group.files.split(" "), "")}\n${wrap(
        group.upstream.map((path, index) => (index === group.upstream.length - 1 ? path : `${path},`)),
        "  ",
      )}\n`,
  );
  return [header].concat(groups).join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const notice = renderGitNotice(readFileSync(ledgerPath, "utf8"));
  if (process.argv.includes("--check")) {
    assert.equal(readFileSync(noticePath, "utf8"), notice, "NOTICE is stale: run scripts/git-notice.ts");
  } else {
    writeFileSync(noticePath, notice);
  }
}
