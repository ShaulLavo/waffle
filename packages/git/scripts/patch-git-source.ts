import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const original = "  return staleness\n}";
const replacement = `  // Full precision plus the racy-index window: coarse or equal timestamps cannot
  // prove equal content immediately after a write. Rehash these recent files.
  return staleness ||
    e.mtimeNanoseconds !== s.mtimeNanoseconds ||
    e.ctimeNanoseconds !== s.ctimeNanoseconds ||
    s.mtimeSeconds >= Math.floor(Date.now() / 1000) - 1
}

// Waffle: native Git writes the index through \`index.lock\` (lockfile.c,
// hold_lock_file_for_update). A command that writes the index takes the lock before it reads
// anything, passes it here as \`cache.indexLock\`, and keeps it until the command ends: each
// write goes to a temporary file renamed over the index, so no other Git command can write
// between them. Any other write takes the lock now and, as native \`verify_index\`
// (read-cache.c) does, writes only if the trailing checksum of the index on disk is still the
// one this copy was read with. Another writer's lock or write fails the command instead of
// being clobbered, and a gentle write, the stat refresh that native \`status\` makes only when
// it can, skips instead. Returns the new index's stats, or null when the write was skipped or
// another writer replaced the index right after it, so the caller reads it again.
async function writeIndexLocked(fs, filepath, checksum, bytes, cache, gentle) {
  const promises = fs._original_unwrapped_fs.promises ?? fs._original_unwrapped_fs;
  if (cache.indexLock?.held) return replaceIndexHeld(fs, promises, filepath, bytes)
  const lock = \`\${filepath}.lock\`;
  try {
    await promises.writeFile(lock, bytes, { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      // The exclusive create succeeded and the write failed: the lock is ours to remove.
      await promises.unlink(lock).catch(() => {});
      throw error
    }
    if (gentle) return null
    throw new Error(\`Unable to create '\${lock}': File exists. Another git process seems to be running in this repository; if not, remove the file and try again.\`)
  }
  let renamed = false;
  try {
    if ((await indexChecksum(fs, filepath)) !== checksum) {
      if (gentle) return null
      throw new Error(\`\${filepath} changed while this command was using it; not overwriting it\`)
    }
    const ours = await fs.lstat(lock);
    await promises.rename(lock, filepath);
    renamed = true;
    return ownStats(fs, filepath, ours)
  } finally {
    if (!renamed) await promises.unlink(lock).catch(() => {});
  }
}

// Waffle: under the command's lock, replace the index through a temporary file and keep the lock.
async function replaceIndexHeld(fs, promises, filepath, bytes) {
  const temporary = \`\${filepath}.waffle-new\`;
  let renamed = false;
  try {
    await promises.writeFile(temporary, bytes);
    await promises.rename(temporary, filepath);
    renamed = true;
  } finally {
    if (!renamed) await promises.unlink(temporary).catch(() => {});
  }
  return fs.lstat(filepath)
}

// Waffle: the stats of the index just renamed into place, or null when another writer has
// already replaced it: every writer renames a new file, so the inode tells them apart.
async function ownStats(fs, filepath, ours) {
  const stats = await fs.lstat(filepath);
  return stats && stats.ino === ours.ino ? stats : null
}

// Waffle: the index file's trailing SHA-1, which names its contents, or null without an index.
async function indexChecksum(fs, filepath) {
  const bytes = await fs.read(filepath);
  return bytes && bytes.length >= 20 ? trailer(bytes) : null
}

function trailer(bytes) {
  return Buffer.from(bytes.subarray(bytes.length - 20)).toString('hex')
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
  {
    // The index was written in place, with only an in-process lock: a concurrent native Git
    // command could interleave with it or have its own index write clobbered.
    pristine: `  static async acquire({ fs, gitdir, cache, allowUnmerged = true }, closure) {`,
    patched: `  // Waffle: \`gentle\` marks a stat refresh, written only if the index lock can be taken.
  static async acquire({ fs, gitdir, cache, allowUnmerged = true, gentle = false }, closure) {`,
  },
  {
    pristine: `        const buffer = await index.toObject();
        await fs.write(filepath, buffer);
        // Update cached stat value
        theIndexCache.stats.set(filepath, await fs.lstat(filepath));
        index._dirty = false;`,
    patched: `        // Waffle: write through index.lock; see writeIndexLocked.
        const buffer = await index.toObject();
        let written = null;
        try {
          written = await writeIndexLocked(
            fs, filepath, theIndexCache.checksums?.get(filepath) ?? null, buffer, cache, gentle
          );
        } finally {
          index._dirty = false;
          // A write that failed, was skipped or was replaced leaves this copy unproven: read the
          // file again.
          if (written === null) {
            theIndexCache.map.delete(filepath);
            theIndexCache.stats.delete(filepath);
          }
        }
        // Update cached stat value
        if (written !== null) {
          theIndexCache.stats.set(filepath, written);
          (theIndexCache.checksums ??= new Map()).set(filepath, trailer(buffer));
        }`,
  },
  {
    // The cache kept only the index's stats, which cannot tell its own write from another
    // writer's that follows at once. Keep the checksum of the bytes read, as native does.
    pristine: `  const index = await GitIndex.from(rawIndexFile);
  // cache the GitIndex object so we don't need to re-read it every time.
  cache.map.set(filepath, index);`,
    patched: `  const index = await GitIndex.from(rawIndexFile);
  // cache the GitIndex object so we don't need to re-read it every time.
  cache.map.set(filepath, index);
  // Waffle: the checksum writeIndexLocked compares, as native verify_index does.
  (cache.checksums ??= new Map()).set(
    filepath,
    rawIndexFile && rawIndexFile.length >= 20 ? trailer(rawIndexFile) : null
  );`,
  },
  {
    pristine: `    await GitIndexManager.acquire({ fs, gitdir, cache }, async index => {
      for (const { filepath, stage, stats, oid } of refreshQueue) {`,
    patched: `    // Waffle: a refresh only records stats, so like native it is skipped when the lock is held.
    await GitIndexManager.acquire({ fs, gitdir, cache, gentle: true }, async index => {
      for (const { filepath, stage, stats, oid } of refreshQueue) {`,
  },
  {
    // Writing a config section did not escape its subsection, so a branch named `a"b` wrote
    // `[branch "a"b"]`, which native Git cannot parse. The reader already unescapes `\x`.
    pristine: `        if (subsection != null) {
          return \`[\${section} "\${subsection}"]\`
        }`,
    patched: `        if (subsection != null) {
          // Waffle: escape '"' and '\\\\' in the subsection, as native Git writes it.
          return \`[\${section} "\${subsection.replace(/["\\\\]/g, '\\\\$&')}"]\`
        }`,
  },
  {
    // The config reader dropped a variable line whose value held U+2028 or U+2029, which `.`
    // does not match, so a branch named with one lost its `branch.<name>.merge` on the next
    // write. Native `parse_value` takes every byte up to the newline; the value parser
    // already skips the whitespace around `=`.
    pristine: `const VARIABLE_LINE_REGEX = /^([A-Za-z][A-Za-z0-9-]*)(?:\\s*=\\s*(.*))?$/;`,
    patched: `// Waffle: a value runs to the end of the line, U+2028 and U+2029 included, as in native Git.
const VARIABLE_LINE_REGEX = /^([A-Za-z][A-Za-z0-9-]*)(?:[ \\t]*=(.*))?$/s;`,
  },
  {
    // The symbolic-ref writer trimmed its target with `String#trim`, which strips U+2028 and
    // U+2029, so checking out `tail<U+2029>` pointed HEAD at `refs/heads/tail`. Native
    // `create_symref` writes the name as given.
    pristine: `      fs.write(join(gitdir, ref), 'ref: ' + \`\${value.trim()}\\n\`, 'utf8')`,
    patched: `      // Waffle: write the target as given, as native Git does.
      fs.write(join(gitdir, ref), 'ref: ' + \`\${value}\\n\`, 'utf8')`,
  },
  {
    // The loose-ref reader trimmed every Unicode space, so a symbolic ref to `tail<U+2029>`
    // resolved `tail`, and it required a space after `ref:`. Native `parse_loose_ref_contents`
    // strips trailing whitespace, and the whitespace after `ref:`, with Git's ASCII `isspace`:
    // space, tab, LF and CR (refs/files-backend.c, ctype.c).
    pristine: `    // Is it a ref pointer?
    if (ref.startsWith('ref: ')) {
      ref = ref.slice('ref: '.length);
      return GitRefManager.resolve({ fs, gitdir, ref, depth, visited })`,
    patched: `    // Is it a ref pointer?
    // Waffle: \`ref:\` then optional ASCII whitespace, as native Git reads it.
    if (ref.startsWith('ref:')) {
      ref = ref.slice('ref:'.length).replace(/^[\\t\\n\\r ]+/, '');
      return GitRefManager.resolve({ fs, gitdir, ref, depth, visited })`,
  },
  {
    pristine: `        return GitRefManager.resolve({
          fs,
          gitdir,
          ref: sha.trim(),`,
    patched: `        return GitRefManager.resolve({
          fs,
          gitdir,
          // Waffle: strip only trailing ASCII whitespace, as native Git does.
          ref: sha.replace(/[\\t\\n\\r ]+$/, ''),`,
  },
  {
    // The config reader trimmed each line with `String#trim`, so a value ending in U+2028 or
    // U+2029, such as `branch.tail<U+2029>.merge`, read back without it. Native config.c skips
    // only Git's ASCII `isspace` around names and values. `String#trim` also hid a leading
    // UTF-8 BOM, which native skips; once the trim was ASCII-only, a BOM before the first
    // section hid that section, so the BOM is skipped explicitly. The line itself keeps it.
    pristine: `      ? text.split('\\n').map(line => {
          let name = null;
          let value = null;

          const trimmedLine = line.trim();`,
    patched: `      ? text.split('\\n').map((line, index) => {
          let name = null;
          let value = null;

          // Waffle: skip a leading UTF-8 BOM, and trim only ASCII whitespace, as native Git does.
          const unmarked = index === 0 ? line.replace(/^\\uFEFF/, '') : line;
          const trimmedLine = unmarked.replace(/^[\\t\\r ]+|[\\t\\r ]+$/g, '');`,
  },
  {
    // The section header's comment used `.`, which stops at U+2028 and U+2029, so a header
    // such as `[checkout] # a<U+2028>b` was not a header and its variables joined the section
    // above. Native `get_base_var` reads a header and ignores the rest of the line.
    pristine: `const SECTION_LINE_REGEX =
  /^\\[([A-Za-z0-9-.]+)(?:[ \\t]+"((?:[^"\\\\]|\\\\.)*)")?\\][ \\t]*(?:[#;].*)?$/;`,
    patched: `// Waffle: a comment runs to the end of the line, U+2028 and U+2029 included, as in native Git.
const SECTION_LINE_REGEX =
  /^\\[([A-Za-z0-9-.]+)(?:[ \\t]+"((?:[^"\\\\]|\\\\.)*)")?\\][ \\t]*(?:[#;].*)?$/s;`,
  },
  {
    // The value parser dropped a form feed or vertical tab outside quotes as whitespace, so
    // `guess = true<FF>` read as `true`. Native `parse_value` uses Git's `isspace` (ctype.c),
    // which is space, tab, CR and LF only, and keeps the byte: the value is not a boolean.
    pristine: `    if (!inQuotes && /[ \\t\\r\\v\\f]/.test(c)) {`,
    patched: `    // Waffle: Git's isspace, which excludes \\v and \\f.
    if (!inQuotes && /[ \\t\\r]/.test(c)) {`,
  },
  {
    // The shallow reader kept each whole line, so a CRLF line or an uppercase ID never matched
    // a commit and ancestry walks crossed the boundary, and any other line was kept silently.
    // Native `is_repository_shallow` (shallow.c) reads each record with `fgets` into a 1024-byte
    // buffer, so a longer line is several records. It reads an ID in either case at the start of
    // each record, ignores the rest, and dies on a record without one.
    pristine: `      const text = await fs.read(filepath, { encoding: 'utf8' });
      if (text === null) return oids // no file
      if (text.trim() === '') return oids // empty file
      text
        .trim()
        .split('\\n')
        .map(oid => oids.add(oid));`,
    patched: `      // Waffle: read the bytes as native Git does, with fgets into a 1024-byte buffer: a record
      // ends after a newline or 1023 bytes, and one without an object ID is refused.
      const bytes = await fs.read(filepath);
      if (bytes === null) return oids // no file
      for (let start = 0; start < bytes.length; ) {
        const newline = bytes.indexOf(10, start);
        const end = Math.min(newline === -1 ? bytes.length : newline + 1, start + 1023);
        const record = bytes.slice(start, end);
        start = end;
        const text = record.toString('latin1');
        if (!/^[0-9a-fA-F]{40}/.test(text)) throw new Error(\`bad shallow line: \${record.toString()}\`)
        oids.add(text.slice(0, 40).toLowerCase());
      }`,
  },
];

/** One upstream edit. `core` hunks exist only in the main entry, not in `managers`. */
interface SourceHunk {
  readonly pristine: string;
  readonly patched: string;
  readonly core?: boolean;
}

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
    const unpatched = rawPathHunks.reduce(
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
    for (const hunk of rawPathHunks)
      assert.equal(pristine.split(hunk.pristine).length, hunkCount(file, hunk) + 1);
    const patched =
      (file.endsWith(".js") ? browserBuffer : "") +
      rawPathHunks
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
