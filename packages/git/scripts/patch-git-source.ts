import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const original = "  return staleness\n}";
const replacement = `  // Waffle: full precision, so a same-sized rewrite within one second differs.
  return staleness ||
    e.mtimeNanoseconds !== s.mtimeNanoseconds ||
    e.ctimeNanoseconds !== s.ctimeNanoseconds
}

// Waffle: native Git's racy-git rule (read-cache.c, is_racy_timestamp). An index entry whose
// recorded mtime is not older than the index file it was read from may have changed again
// within that timestamp, so matching stats cannot prove its content unchanged.
function isRacy(index, entry) {
  if (!index._stamp) return false
  const stamp = normalizeStats(index._stamp);
  const recorded = normalizeStats(entry);
  return (
    recorded.mtimeSeconds > stamp.mtimeSeconds ||
    (recorded.mtimeSeconds === stamp.mtimeSeconds &&
      recorded.mtimeNanoseconds >= stamp.mtimeNanoseconds)
  )
}

// Waffle: native Git's smudged-entry check (read-cache.c, ce_match_stat_basic and ie_modified).
// An entry recorded with size 0 whose blob is not the empty blob was smudged, or its stats were
// never read, so they prove nothing, even against an empty file: only its content can.
function statsUnproven(index, entry) {
  const smudged = entry.size === 0 && entry.oid !== 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
  return smudged || isRacy(index, entry)
}

// Waffle: native Git's ce_smudge_racily_clean_entry. A newer index ends every entry's racy
// window, so before writing one, an entry that was racy against the index it was read from and
// has not been hashed clean since gets size 0: its stats can no longer match, and the next
// reader hashes it instead of trusting them. A hash vouches only for the write that follows it.
function smudgeRacy(index) {
  for (const entry of index.entriesFlat) {
    if (!entry._verified && isRacy(index, entry)) entry.size = 0;
    delete entry._verified;
  }
}`;

const incompleteMerge = `        trees: [TREE({ ref: results.oid })],
        map: async function (filepath, [entry]) {
          const path = \`\${dir}/\${filepath}\`;
          if ((await entry.type()) === 'blob') {
            const mode = await entry.mode();
            const content = await entry.content();
            await fs.write(path, content, { mode });
          }
          return true
        },`;
const completeMerge = `        trees: [TREE({ ref: ourOid }), TREE({ ref: results.oid })],
        map: async function (filepath, [before, entry]) {
          const path = \`\${dir}/\${filepath}\`;
          const conflict = unmergedFiles.includes(filepath);
          if (!entry && (await before?.type()) === 'blob' && !conflict) {
            await fs.rm(path);
            index.delete({ filepath });
          }
          if ((await entry?.type()) !== 'blob') return true
          const mode = await entry.mode();
          const content = await entry.content();
          await fs.write(path, content, { mode });
          if (conflict) return true
          index.insert({ filepath, oid: await entry.oid(), stats: await fs.lstat(path) });
          return true
        },`;

const missingAbortPath = `              }
            : undefined
        }

        if (unmodified) return false`;
const preservedAbortPath = `              }
            : (await workdir?.type()) === 'blob' || (await index?.type()) === 'blob'
              ? { path, type: 'remove' }
              : false
        }

        if (unmodified) return false`;
const missingAbortRemoval = `          if (!entry) {
            await fs.rmdir(\`\${dir}/\${entry.path}\`, { recursive: true });
            index.delete({ filepath: entry.path });
            continue
          }`;
const completeAbortRemoval = `          if (entry.type === 'remove') {
            await fs.rm(\`\${dir}/\${entry.path}\`);
            index.delete({ filepath: entry.path });
            continue
          }`;

/**
 * Upstream decodes tree and index names with a lossy UTF-8 decoder, so a raw byte becomes
 * U+FFFD and is written back as `ef bf bd`. These hunks make the decode strict, so no read can
 * ever rewrite a name. The error carries the name as shown, for `src/git-names.ts`, whose
 * preflight reads every tree and index first and names the path from the repository root.
 * The injected source avoids `${`, so `String.raw` keeps it verbatim. The last two hunks keep
 * a raw name in a directory listing from being lost or read late: listing refs passes the
 * refusal on, and checkout no longer walks untracked directories it cannot change.
 */
const rawPathHunks: SourceHunk[] = [
  {
    pristine: "function parseBuffer(buffer) {\n",
    patched: String.raw`// Waffle: refuse tree and index names that are not valid UTF-8. A lossy decode
// would turn each raw byte into U+FFFD and write the file back under another name.
const strictGitPathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeGitPath(bytes) {
  try {
    return strictGitPathDecoder.decode(bytes)
  } catch (_) {
    throw invalidGitPathError(showRawGitPath(bytes))
  }
}

// Spell each byte that is not part of a valid UTF-8 sequence as \xNN.
function showRawGitPath(bytes) {
  let shown = '';
  let start = 0;
  while (start < bytes.length) {
    // The count of leading one bits in the lead byte is the sequence length.
    const size = Math.max(1, Math.clz32(~(bytes[start] << 24)));
    try {
      shown += strictGitPathDecoder.decode(bytes.subarray(start, start + size));
      start += size;
    } catch (_) {
      shown += '\\x' + bytes[start].toString(16).padStart(2, '0');
      start += 1;
    }
  }
  return shown
}

function invalidGitPathError(path) {
  const error = new Error(
    'EILSEQ: ' + path + ": name is not valid UTF-8, and Waffle's Git requires UTF-8 names"
  );
  error.code = 'EILSEQ';
  error.data = { path };
  return error
}

function parseBuffer(buffer) {
`,
  },
  {
    pristine: "    const path = buffer.slice(space + 1, nullchar).toString('utf8');",
    patched: "    const path = decodeGitPath(buffer.slice(space + 1, nullchar));",
  },
  {
    pristine: "      entry.path = reader.toString('utf8', pathlength);",
    patched: "      entry.path = decodeGitPath(reader.slice(pathlength));",
  },
  {
    // Listing refs swallowed every error, so a raw ref name made the list empty.
    pristine: `      files = files.map(x => x.replace(\`\${gitdir}/\${filepath}/\`, ''));
    } catch (err) {
      files = [];`,
    patched: `      files = files.map(x => x.replace(\`\${gitdir}/\${filepath}/\`, ''));
    } catch (err) {
      // Waffle: a name that is not valid UTF-8 is an error, not an empty ref list.
      if (err.code === 'EILSEQ') throw err
      files = [];`,
  },
  {
    // Checkout descended into untracked directories it cannot change, reading them late.
    pristine: `            return ['delete', fullpath]
          }
          return
        // New entries`,
    patched: `            return ['delete', fullpath]
          }
          // Waffle: nothing under a directory that neither the commit nor the index has can
          // change, so do not walk into it.
          return filepaths ? undefined : null
        // New entries`,
    core: true,
  },
  {
    // Checkout walked into a submodule's work tree under its gitlink; status does not.
    pristine: `  let count = 0;
  return _walk({
    fs,
    cache,
    dir,
    gitdir,
    trees: [restoreFromIndex ? STAGE() : TREE({ ref }), WORKDIR(), STAGE()],
    map: async function (fullpath, [commit, workdir, stage]) {
      if (fullpath === '.') return
      // match against base paths
      if (filepaths && !filepaths.some(base => worthWalking(fullpath, base))) {
        return null
      }
`,
    patched: `  let count = 0;
  // Waffle: a gitlink's directory is a submodule's work tree, which checkout leaves alone like
  // native Git. Analyze still emits the gitlink's own operation but does not walk under it.
  const gitlinks = new Set();
  return _walk({
    fs,
    cache,
    dir,
    gitdir,
    trees: [restoreFromIndex ? STAGE() : TREE({ ref }), WORKDIR(), STAGE()],
    iterate: (walk, children) =>
      Promise.all(
        [...children]
          .filter(paths => {
            const path = paths.find(path => path);
            return !gitlinks.has(path.slice(0, Math.max(path.lastIndexOf('/'), 0)))
          })
          .map(walk)
      ),
    map: async function (fullpath, [commit, workdir, stage]) {
      if (fullpath === '.') return
      // match against base paths
      if (filepaths && !filepaths.some(base => worthWalking(fullpath, base))) {
        return null
      }
      if ((await commit?.type()) === 'commit' || (await stage?.type()) === 'commit') {
        gitlinks.add(fullpath);
      }
`,
    core: true,
  },
];

/** One upstream edit. `core` hunks exist only in the main entry, not in `managers`. */
interface SourceHunk {
  readonly pristine: string;
  readonly patched: string;
  readonly core?: boolean;
}

/**
 * Native Git's racy-index rule in place of a wall-clock window. The index records the stats of
 * the file it was read from, and an entry is rehashed when its recorded mtime is not older than
 * that file's. The index file's own freshness no longer makes the index manager re-read it.
 */
const racyHunks: SourceHunk[] = [
  {
    pristine: `      const index = theIndexCache.map.get(filepath);
      unmergedPaths = index.unmergedPaths;`,
    patched: `      const index = theIndexCache.map.get(filepath);
      // Waffle: the stats of the index file this copy matches, for isRacy.
      index._stamp = theIndexCache.stats.get(filepath);
      unmergedPaths = index.unmergedPaths;`,
  },
  {
    pristine: `          if (!stage || compareStats(stats, stage, filemode, trustino)) {`,
    patched: `          // Waffle: a racily clean or smudged entry's stats prove nothing, so hash the file.
          const racy = !!stage && statsUnproven(index, stage);
          if (!stage || racy || compareStats(stats, stage, filemode, trustino)) {`,
  },
  {
    pristine: `                (!filemode || stats.mode === stage.mode) &&
                compareStats(stats, stage, filemode, trustino)`,
    patched: `                (!filemode || stats.mode === stage.mode) &&
                // Waffle: rewriting the index also ends a racy entry's window.
                (racy || compareStats(stats, stage, filemode, trustino)) &&
                // Waffle: like native refresh_index, never refresh an unmerged entry; inserting
                // it would replace the conflict stages with a resolved stage-0 entry.
                stage.flags.stage === 0`,
  },
  {
    pristine: `    const indexEntry = await GitIndexManager.acquire(
      { fs, gitdir: updatedGitdir, cache },
      async function (index) {
        for (const entry of index) {
          if (entry.path === filepath) return entry
        }
        return null
      }
    );`,
    patched: `    // Waffle: whether the entry's stats prove nothing; see statsUnproven.
    let racy = false;
    const indexEntry = await GitIndexManager.acquire(
      { fs, gitdir: updatedGitdir, cache },
      async function (index) {
        for (const entry of index) {
          if (entry.path !== filepath) continue
          racy = statsUnproven(index, entry);
          return entry
        }
        return null
      }
    );`,
    core: true,
  },
  {
    pristine: `      if (I && !compareStats(indexEntry, stats)) {`,
    patched: `      if (I && !racy && !compareStats(indexEntry, stats)) {`,
    core: true,
  },
  {
    pristine: `      if (index._dirty) {
        // Acquire a file lock while we're writing the index file
        // let fileLock = await Lock(filepath)
        const buffer = await index.toObject();`,
    patched: `      if (index._dirty) {
        // Acquire a file lock while we're writing the index file
        // let fileLock = await Lock(filepath)
        // Waffle: keep racy entries that were not hashed clean from looking clean; see smudgeRacy.
        smudgeRacy(index);
        const buffer = await index.toObject();`,
  },
  {
    pristine: `        if (index.entriesMap.get(filepath) !== stage) continue
        index.insert({ filepath, stats, oid });`,
    patched: `        if (index.entriesMap.get(filepath) !== stage) continue
        index.insert({ filepath, stats, oid });
        // Waffle: the walk hashed this file clean, so smudgeRacy keeps its stats.
        index.entriesMap.get(filepath)._verified = true;`,
  },
  {
    pristine: `                  index.insert({ filepath: entry._fullpath, stats, oid });`,
    patched: `                  index.insert({ filepath: entry._fullpath, stats, oid });
                  // Waffle: hashed clean just now; see smudgeRacy.
                  index.entriesMap.get(entry._fullpath)._verified = true;`,
  },
];
const hunks = rawPathHunks.concat(racyHunks);

/** How often a hunk's pristine text appears in a file: once where it applies, else never. */
function hunkCount(file: string, hunk: SourceHunk) {
  if (file.startsWith("models/")) return 0;
  return hunk.core && file.startsWith("managers/") ? 0 : 1;
}

const sources = [
  ["index.js", "e4b1c6d807e8d7a8889385061f9d7b06e9f147c4da3f8393f98eb99f470e100e"],
  ["index.cjs", "55f1a87544a75ba5970322ec7e3dcaa6f64b0d0e9f3d1d27f609b9463a63fdb8"],
  ["managers/index.js", "780a4b5ea20e2df44e5dfe5aafc694ecba01b71eb62c73275daaba22465b20fb"],
  ["managers/index.cjs", "2a282925897c59d23742b31f743735f877d00c6991348c265a9fc0c8c6c9229f"],
  ["models/index.js", "861f4111e5fcf21d57f77e4197669302fceae4f701deeb88065057d795376514"],
];
const mergeLabel = "ourName: abbreviateRef(ours),";
const headLabel = 'ourName: "HEAD",';
const decodedAbort = "const content = new TextDecoder().decode(entry.content);";
const binaryAbort = "const content = entry.content;";
const browserBuffer = "import { Buffer } from 'buffer';\n";

/** One bounded upstream correctness patch, applied before bundling or running Git. */
export function patchGitSource(root = resolve(import.meta.dirname, "..")) {
  const directory = resolve(root, "node_modules/isomorphic-git");
  const manifest: unknown = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
  assert.ok(manifest && typeof manifest === "object" && "version" in manifest);
  assert.equal(manifest.version, "1.44.5");
  const changes = sources.map(([file, expected]) => {
    const path = resolve(directory, file);
    const source = readFileSync(path, "utf8");
    const unpatched = hunks.reduce(
      (text, hunk) => text.replace(hunk.patched, () => hunk.pristine),
      source.includes(replacement) ? source.replace(replacement, original) : source,
    );
    const withoutLabel = unpatched
      .replace(headLabel, mergeLabel)
      .replace(binaryAbort, decodedAbort)
      .replace(completeMerge, incompleteMerge)
      .replace(preservedAbortPath, missingAbortPath)
      .replace(completeAbortRemoval, missingAbortRemoval);
    const pristine =
      file.endsWith(".js") && withoutLabel.startsWith(browserBuffer)
        ? withoutLabel.slice(browserBuffer.length)
        : withoutLabel;
    assert.equal(
      createHash("sha256").update(pristine).digest("hex"),
      expected,
      `unrecognized Git source: ${file}`,
    );
    assert.equal(pristine.split(original).length, file.startsWith("models/") ? 1 : 2);
    if (file === "index.js" || file === "index.cjs")
      assert.equal(pristine.split(incompleteMerge).length, 2);
    for (const hunk of hunks)
      assert.equal(pristine.split(hunk.pristine).length, hunkCount(file, hunk) + 1);
    const patched =
      (file.endsWith(".js") ? browserBuffer : "") +
      hunks
        .reduce((text, hunk) => text.replace(hunk.pristine, () => hunk.patched), pristine)
        .replace(original, replacement)
        .replace(mergeLabel, headLabel)
        .replace(decodedAbort, binaryAbort)
        .replace(incompleteMerge, completeMerge)
        .replace(missingAbortPath, preservedAbortPath)
        .replace(missingAbortRemoval, completeAbortRemoval);
    return { path, source, patched };
  });
  for (const { path, source, patched } of changes)
    if (source !== patched) replacePatchedFile(path, patched);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  patchGitSource();

/** Replace the install-local directory entry, leaving cached hard links unchanged. */
export function replacePatchedFile(path: string, content: string) {
  const temporary = `${path}.waffle-patch-${process.pid}`;
  let created = false;
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    created = true;
    renameSync(temporary, path);
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}
