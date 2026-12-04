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
  if (cache.indexLock?.held) return replaceIndexHeld(fs, promises, filepath, bytes, cache)
  const lock = \`\${filepath}.lock\`;
  // Create the lock empty and exclusively first: a failed create is never ours to remove.
  try {
    await promises.writeFile(lock, new Uint8Array(), { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    if (gentle) return null
    throw new Error(\`Unable to create '\${lock}': File exists. Another git process seems to be running in this repository; if not, remove the file and try again.\`)
  }
  cache.heldFiles?.add(lock);
  let renamed = false;
  try {
    await promises.writeFile(lock, bytes);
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
    cache.heldFiles?.delete(lock);
  }
}

// Waffle: under the command's lock, replace the index through a temporary file and keep the lock.
async function replaceIndexHeld(fs, promises, filepath, bytes, cache) {
  const temporary = \`\${filepath}.waffle-new\`;
  cache.heldFiles?.add(temporary);
  let renamed = false;
  try {
    await promises.writeFile(temporary, bytes);
    await promises.rename(temporary, filepath);
    renamed = true;
  } finally {
    if (!renamed) await promises.unlink(temporary).catch(() => {});
    cache.heldFiles?.delete(temporary);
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
    patched: `        const buffer = await index.toObject();
        // Waffle: write through index.lock; see writeIndexLocked.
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
    // The work-tree walker listed Git metadata as content: a forced walk did not ignore `.git`,
    // and a separate gitdir inside the work tree was never ignored. Native `treat_path` (dir.c)
    // skips every entry named `.git`.
    pristine: `    const { fs, dir } = this;
    const names = await fs.readdir(join(dir, filepath));
    if (names === null) return null
    return names.map(name => join(filepath, name))`,
    patched: `    const { fs, dir, gitdir } = this;
    const names = await fs.readdir(join(dir, filepath));
    if (names === null) return null
    // Waffle: Git metadata is never work-tree content, so no status, add, checkout or stash
    // walk lists an entry named .git, nor the metadata directory wherever it lives.
    return names
      .filter(name => name !== '.git')
      .map(name => join(filepath, name))
      .filter(path => join(dir, path) !== join(gitdir))`,
  },
  {
    // The tree parser's reserved-name rule (native verify_path with protectNTFS and protectHFS)
    // was inline, so nothing could check an index or work-tree path against it, and Waffle
    // staged names such as `.GIT/x` or `git~1` that it then could not read back from its own
    // commit. The rule becomes one function, unchanged, which the managers entry exports.
    pristine: `UnsafeFilepathError.code = 'UnsafeFilepathError';`,
    patched: `UnsafeFilepathError.code = 'UnsafeFilepathError';

// Waffle: the reserved-name rule of the tree parser below, shared with index and work-tree
// paths so a name Waffle could not read back from a tree is never staged.
function isReservedEntryName(path) {
  // Reserved entry names, matching git's verify_path(): path separators,
  // "." and ".." (which resolve outside the working directory), and ".git" (which git
  // disallows as a path component). Checks mirror git's is_ntfs_dotgit() and
  // is_hfs_dotgit(): case-insensitive, trailing dots/spaces stripped (NTFS),
  // NTFS 8.3 short name aliases (git~1..git~9), NTFS Alternate Data Streams, and
  // HFS+ ignorable Unicode characters stripped (zero-width joiners, directional
  // marks, BOM, etc.).
  const hfsClean = path.replace(
    /[\\u200C-\\u200F\\u202A-\\u202E\\u206A-\\u206F\\uFEFF]/g,
    ''
  );
  // NTFS Alternate Data Streams are referenced as \`<name>:<stream>:<type>\`, and a
  // directory's default stream lets \`.git::$INDEX_ALLOCATION\` resolve to the \`.git\`
  // directory itself. git forbids *any* ADS, so only the portion before the first
  // colon names the actual entry we normalize and check.
  const ntfsClean = hfsClean.split(':')[0];
  const normalized = ntfsClean.toLowerCase().replace(/[. ]+$/, '');
  return (
    path.includes('\\\\') ||
    path.includes('/') ||
    hfsClean === '.' ||
    hfsClean === '..' ||
    normalized === '.git' ||
    /^\\.?git~[1-9]$/.test(normalized)
  )
}`,
  },
  {
    pristine: `    // Reject reserved entry names, matching git's verify_path(): path separators,
    // "." and ".." (which resolve outside the working directory), and ".git" (which git
    // disallows as a path component). Checks mirror git's is_ntfs_dotgit() and
    // is_hfs_dotgit(): case-insensitive, trailing dots/spaces stripped (NTFS),
    // NTFS 8.3 short name aliases (git~1..git~9), NTFS Alternate Data Streams, and
    // HFS+ ignorable Unicode characters stripped (zero-width joiners, directional
    // marks, BOM, etc.).
    const hfsClean = path.replace(
      /[\\u200C-\\u200F\\u202A-\\u202E\\u206A-\\u206F\\uFEFF]/g,
      ''
    );
    // NTFS Alternate Data Streams are referenced as \`<name>:<stream>:<type>\`, and a
    // directory's default stream lets \`.git::$INDEX_ALLOCATION\` resolve to the \`.git\`
    // directory itself. git forbids *any* ADS, so only the portion before the first
    // colon names the actual entry we normalize and check.
    const ntfsClean = hfsClean.split(':')[0];
    const normalized = ntfsClean.toLowerCase().replace(/[. ]+$/, '');
    if (
      path.includes('\\\\') ||
      path.includes('/') ||
      hfsClean === '.' ||
      hfsClean === '..' ||
      normalized === '.git' ||
      /^\\.?git~[1-9]$/.test(normalized)
    ) {
      throw new UnsafeFilepathError(path)
    }`,
    patched: `    // Waffle: the rule is isReservedEntryName, shared with index and work-tree paths.
    if (isReservedEntryName(path)) {
      throw new UnsafeFilepathError(path)
    }`,
  },
  {
    pristine: `export { GitConfigManager, GitIgnoreManager, GitIndexManager, GitRefManager, GitRemoteHTTP, GitRemoteManager, GitShallowManager, GitStashManager };`,
    patched: `export { GitConfigManager, GitIgnoreManager, GitIndexManager, GitRefManager, GitRemoteHTTP, GitRemoteManager, GitShallowManager, GitStashManager, isReservedEntryName };`,
    only: ["managers/index.js"],
  },
  {
    pristine: `exports.GitStashManager = GitStashManager;`,
    patched: `exports.GitStashManager = GitStashManager;
exports.isReservedEntryName = isReservedEntryName;`,
    only: ["managers/index.cjs"],
  },
  {
    // statusMatrix checked ignore rules without its resolved gitdir, so upstream looked for
    // `<dir>/.git/info/exclude` through a `.git` file: ENOTDIR on Waffle's filesystem, and
    // the separate gitdir's exclude rules silently skipped on Node.
    pristine: `            const isIgnored = await GitIgnoreManager.isIgnored({
              fs,
              dir,
              filepath,
            });`,
    patched: `            const isIgnored = await GitIgnoreManager.isIgnored({
              fs,
              dir,
              // Waffle: the resolved gitdir, which a .git file may name.
              gitdir: updatedGitdir,
              filepath,
            });`,
    core: true,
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
  /** The only files the hunk applies to, for text that exists in one build alone. */
  readonly only?: readonly string[];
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
  if (hunk.only) return hunk.only.includes(file) ? 1 : 0;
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
