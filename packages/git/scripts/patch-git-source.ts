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

// Waffle: a loose ref's contents as native parse_loose_ref_contents reads them (Git v2.56.0,
// refs/files-backend.c): trailing ASCII whitespace stripped; after 'ref:' and optional
// whitespace, a symbolic target that ends at a NUL; otherwise an object ID in either case that
// ends the contents or is followed by a NUL or whitespace, as FETCH_HEAD's metadata is. Anything
// else is returned as it was, and fails to resolve as before.
function looseRefTarget(contents) {
  const text = contents.replace(/[\t\n\r ]+$/, '');
  if (text.startsWith('ref:')) return 'ref: ' + text.slice(4).replace(/^[\t\n\r ]+/, '').split('\0')[0]
  const oid = /^[0-9a-fA-F]{40}(?![^\0\t\n\r ])/.exec(text);
  return oid ? oid[0].toLowerCase() : text
}

// Waffle: native check_refname_format with REFNAME_ALLOW_ONELEVEL (refs.c).
function checkRefnameFormat(name) {
  return (
    name !== '' &&
    name !== '@' &&
    !/[~^:?*[\\]/.test(name) &&
    !Array.from(name).some(character => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127
    }) &&
    !name.includes('..') &&
    !name.includes('@{') &&
    !name.endsWith('.') &&
    name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
  )
}

// Waffle: native refname_is_safe (refs.c). A name that fails the format but stays inside refs/,
// or is all capitals and underscores, is a broken ref rather than a fatal error.
function refnameIsSafe(name) {
  if (!name.startsWith('refs/')) return /^[A-Z_]+$/.test(name)
  const rest = name.slice('refs/'.length);
  return rest.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

// Waffle: a packed-refs file read as native refs/packed-backend.c reads it (Git v2.56.0).
// The file may start with a '# pack-refs with:' header, whose unknown traits are ignored, and
// must end in LF. Without the 'sorted' trait, its records are sorted first, and each line that
// is not a peeled line must be long enough to hold one. A record is '<oid><space><name>', the
// space any of Git's ASCII isspace and the object ID in either case, optionally followed by a
// '^<oid>' peeled line. A lookup finds a name by binary search and reads only that record; a
// listing reads every record from the first one at its prefix to the last, and fails on any
// line that is not one. Waffle also refuses the file if any name is not valid UTF-8.
function readPackedRefs(bytes, path) {
  const snapshot = packedRefsSnapshot(bytes || new Uint8Array(), path);
  return {
    get: name => packedRefLookup(snapshot, name),
    has: name => packedRefLookup(snapshot, name) !== undefined,
    list: (prefix, includeBroken) => packedRefList(snapshot, prefix, includeBroken),
    // The file without the named records, as native write_with_updates writes it, or null when
    // none is there. Every kept record is written anew by write_packed_entry: a lowercase object
    // ID, one space and the name, and its peeled line if it had one. A broken name keeps its
    // place with a zero object ID and no peeled line.
    without(names) {
      const records = packedRefList(snapshot, '', true);
      const kept = records.filter(record => !names.includes(record.name));
      if (kept.length === records.length) return null
      const lines = kept.map(record =>
        record.oid + ' ' + record.name + '\n' + (record.peeled ? '^' + record.peeled + '\n' : '')
      );
      return new TextEncoder().encode('# pack-refs with: peeled fully-peeled sorted \n' + lines.join(''))
    },
  }
}

function packedRefsSnapshot(bytes, path) {
  const snapshot = { bytes, start: 0, path };
  if (bytes.length === 0) return snapshot
  let sorted = false;
  if (bytes[0] === 0x23) {
    const eol = bytes.indexOf(0x0a);
    if (eol === -1) throw packedRefsLineError(bytes, 0, path)
    // Native copies the line as a C string, so its traits end at a NUL.
    const nul = bytes.subarray(0, eol).indexOf(0);
    const header = asciiAt(bytes, 0, nul === -1 ? eol : nul);
    if (!header.startsWith('# pack-refs with: ')) throw packedRefsLineError(bytes, 0, path)
    sorted = header.slice('# pack-refs with: '.length).split(' ').includes('sorted');
    snapshot.start = eol + 1;
  }
  // verify_buffer_safe: the last record ends in LF and is long enough to hold an object ID.
  const last = packedRecordStart(bytes, snapshot.start, bytes.length - 1);
  if (snapshot.start < bytes.length && (bytes[bytes.length - 1] !== 0x0a || bytes.length - last < 42))
    throw packedRefsLineError(bytes, last, path)
  if (!sorted) sortPackedRecords(snapshot);
  requirePackedNamesUtf8(snapshot);
  return snapshot
}

// Waffle: native sort_snapshot. Each record keeps its peeled line.
function sortPackedRecords(snapshot) {
  const { bytes, path } = snapshot;
  const records = [];
  for (let pos = snapshot.start; pos < bytes.length; ) {
    const eol = bytes.indexOf(0x0a, pos);
    if (eol - pos < 42) throw packedRefsLineError(bytes, pos, path)
    const end = bytes[eol + 1] === 0x5e ? bytes.indexOf(0x0a, eol + 1) + 1 : eol + 1;
    records.push(bytes.subarray(pos, end));
    pos = end;
  }
  records.sort((left, right) => compareRecordNames(left, 41, right, 41));
  snapshot.bytes = Buffer.concat(records);
  snapshot.start = 0;
}

// Waffle: every record's name must be valid UTF-8, as every tree and index name must.
function requirePackedNamesUtf8(snapshot) {
  const { bytes, path } = snapshot;
  for (let pos = snapshot.start; pos < bytes.length; ) {
    const eol = bytes.indexOf(0x0a, pos);
    if (bytes[pos] !== 0x5e && eol - pos >= 42) decodePackedName(bytes.subarray(pos + 41, eol), path);
    pos = eol + 1;
  }
}

// Native cmp_packed_ref_records: compare two records' names, each ending at LF.
function compareRecordNames(left, leftStart, right, rightStart) {
  for (let i = 0; ; i++) {
    const l = left[leftStart + i] ?? 0x0a;
    const r = right[rightStart + i] ?? 0x0a;
    if (l === 0x0a) return r === 0x0a ? 0 : -1
    if (r === 0x0a) return 1
    if (l !== r) return l < r ? -1 : 1
  }
}

// Native cmp_record_to_refname: a record that only starts with name sorts after it.
function compareRecordToName(bytes, start, name) {
  for (let i = 0; ; i++) {
    const byte = bytes[start + i] ?? 0x0a;
    if (byte === 0x0a) return i < name.length ? -1 : 0
    if (i === name.length) return 1
    if (byte !== name[i]) return byte < name[i] ? -1 : 1
  }
}

// Native find_start_of_record and find_end_of_record: a peeled line belongs to its record.
function packedRecordStart(bytes, lo, p) {
  while (p > lo && (bytes[p - 1] !== 0x0a || bytes[p] === 0x5e)) p--;
  return p
}

function packedRecordEnd(bytes, p, hi) {
  do p++;
  while (p < hi && (bytes[p - 1] !== 0x0a || bytes[p] === 0x5e))
  return p
}

// Native find_reference_location: the record named name, or where it would be.
function findPackedRecord(snapshot, name, mustExist) {
  const { bytes } = snapshot;
  const wanted = new TextEncoder().encode(name);
  let lo = snapshot.start;
  let hi = bytes.length;
  while (lo !== hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const record = packedRecordStart(bytes, lo, mid);
    const order = compareRecordToName(bytes, record + 41, wanted);
    if (order === 0) return record
    if (order < 0) lo = packedRecordEnd(bytes, mid, hi);
    else hi = record;
  }
  return mustExist ? -1 : lo
}

// Native packed_read_raw_ref: the object the record named name holds, or undefined.
function packedRefLookup(snapshot, name) {
  const record = findPackedRecord(snapshot, name, true);
  if (record === -1) return undefined
  const oid = asciiAt(snapshot.bytes, record, 40);
  if (!/^[0-9a-fA-F]{40}$/.test(oid)) throw packedRefsLineError(snapshot.bytes, record, snapshot.path)
  return oid.toLowerCase()
}

// Native packed_ref_iterator with a prefix: every record from the first at the prefix through
// the last that starts with it, each read as next_record reads it. Broken names are left out
// unless includeBroken, as native DO_FOR_EACH_INCLUDE_BROKEN.
function packedRefList(snapshot, prefix, includeBroken) {
  const { bytes, path } = snapshot;
  const refs = [];
  const wanted = new TextEncoder().encode(prefix);
  let pos = prefix ? findPackedRecord(snapshot, prefix, false) : snapshot.start;
  while (pos < bytes.length) {
    const record = packedRefRecord(bytes, pos, path);
    pos = record.end;
    const order = comparePrefix(bytes, record.start + 41, wanted);
    if (order > 0) break
    if (order === 0 && (includeBroken || !record.broken)) refs.push(record);
  }
  return refs
}

// Native compare_prefix: how a name's first bytes order against a prefix.
function comparePrefix(bytes, start, prefix) {
  for (let i = 0; i < prefix.length; i++) {
    const byte = bytes[start + i];
    if (byte !== prefix[i]) return byte < prefix[i] ? -1 : 1
  }
  return 0
}

// Waffle: one packed-refs record at pos, as native next_record reads it.
function packedRefRecord(bytes, pos, path) {
  const oid = asciiAt(bytes, pos, 40);
  if (bytes.length - pos < 42 || !/^[0-9a-fA-F]{40}$/.test(oid) || !isGitSpace(bytes[pos + 40]))
    throw packedRefsLineError(bytes, pos, path)
  const eol = bytes.indexOf(0x0a, pos + 41);
  if (eol === -1) throw packedRefsLineError(bytes, pos, path)
  const raw = bytes.subarray(pos + 41, eol);
  const nul = raw.indexOf(0);
  if (nul !== -1)
    throw new Error('packed refname contains embedded NULL: ' + decodePackedName(raw.subarray(0, nul), path))
  const name = decodePackedName(raw, path);
  const broken = !checkRefnameFormat(name);
  if (broken && !refnameIsSafe(name)) throw new Error('packed refname is dangerous: ' + name)
  // Native clears a broken record's object ID and suppresses its peeled line.
  const value = broken ? '0'.repeat(40) : oid.toLowerCase();
  const record = { name, oid: value, peeled: undefined, broken, start: pos, end: eol + 1 };
  if (bytes[record.end] !== 0x5e) return record
  const peeled = asciiAt(bytes, record.end + 1, 40);
  if (!/^[0-9a-fA-F]{40}$/.test(peeled) || bytes[record.end + 41] !== 0x0a)
    throw packedRefsLineError(bytes, record.end, path)
  if (!broken) record.peeled = peeled.toLowerCase();
  record.end += 42;
  return record
}

function decodePackedName(raw, path) {
  try {
    return strictGitPathDecoder.decode(raw)
  } catch (_) {
    throw invalidGitPathError(path + ': ' + showRawGitPath(raw))
  }
}

// Git's ASCII isspace: space, tab, LF and CR.
function isGitSpace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function asciiAt(bytes, start, length) {
  return String.fromCharCode.apply(null, bytes.subarray(start, start + length))
}

// Waffle: native die_invalid_line and die_unterminated_line, showing at most 75 bytes.
function packedRefsLineError(bytes, start, path) {
  const eol = bytes.indexOf(0x0a, start);
  const end = eol === -1 ? bytes.length : eol;
  const line = new TextDecoder().decode(bytes.subarray(start, Math.min(end, start + 75)));
  const shown = end - start < 80 ? line : line + '...';
  const kind = eol === -1 ? 'unterminated line in ' : 'unexpected line in ';
  return new Error(kind + path + ': ' + shown)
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
    // packed-refs was read as lossy UTF-8 and parsed loosely, so a raw byte in a packed name
    // became U+FFFD, and deleting another packed branch wrote that name back changed. The loose
    // refs went first, so a packed-refs file that failed to parse lost them anyway.
    pristine: `    // Delete regular ref
    await Promise.all(refs.map(ref => fs.rm(join(gitdir, ref))));
    // Delete any packed ref
    let text = await acquireLock('packed-refs', async () =>
      fs.read(\`\${gitdir}/packed-refs\`, { encoding: 'utf8' })
    );
    const packed = GitPackedRefs.from(text);
    const beforeSize = packed.refs.size;
    for (const ref of refs) {
      if (packed.refs.has(ref)) {
        packed.delete(ref);
      }
    }
    if (packed.refs.size < beforeSize) {
      text = packed.toString();
      await acquireLock('packed-refs', async () =>
        fs.write(\`\${gitdir}/packed-refs\`, text, { encoding: 'utf8' })
      );
    }`,
    patched: `    // Waffle: rewrite packed-refs as native Git does (see readPackedRefs), and only then remove
    // the loose refs. Native files_transaction_prepare rewrites packed-refs before any loose ref
    // is removed, so a packed-refs file it cannot read fails the delete with every ref kept.
    const packedPath = \`\${gitdir}/packed-refs\`;
    await acquireLock('packed-refs', async () => {
      const rewritten = readPackedRefs(await fs.read(packedPath), packedPath).without(refs);
      if (rewritten) await fs.write(packedPath, rewritten);
    });
    await Promise.all(refs.map(ref => fs.rm(join(gitdir, ref))));`,
  },
  {
    pristine: `  static async packedRefs({ fs, gitdir }) {
    const text = await acquireLock('packed-refs', async () =>
      fs.read(\`\${gitdir}/packed-refs\`, { encoding: 'utf8' })
    );
    const packed = GitPackedRefs.from(text);
    return packed.refs
  }`,
    patched: `  static async packedRefs({ fs, gitdir }) {
    // Waffle: look refs up and list them as native Git does; see readPackedRefs.
    const packedPath = \`\${gitdir}/packed-refs\`;
    return acquireLock('packed-refs', async () =>
      readPackedRefs(await fs.read(packedPath), packedPath)
    )
  }`,
  },
  {
    // Listing read every packed name and kept those that started with the directory's name.
    // Native lists the records under the directory's prefix, and fails on a malformed one.
    pristine: `    for (let key of packedMap.keys()) {
      // filter by prefix
      if (key.startsWith(filepath)) {
        // remove prefix
        key = key.replace(filepath + '/', '');
        // Don't include duplicates; the loose files have precedence anyway
        if (!files.includes(key)) {
          files.push(key);
        }
      }
    }`,
    patched: `    // Waffle: list as native iteration does; see readPackedRefs.
    for (const record of packedMap.list(filepath + '/')) {
      const key = record.name.slice(filepath.length + 1);
      // Don't include duplicates; the loose files have precedence anyway
      if (!files.includes(key)) {
        files.push(key);
      }
    }`,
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
    patched: `export { GitConfigManager, GitIgnoreManager, GitIndexManager, GitRefManager, GitRemoteHTTP, GitRemoteManager, GitShallowManager, GitStashManager, isReservedEntryName, checkRefnameFormat, readPackedRefs };`,
    only: ["managers/index.js"],
  },
  {
    pristine: `exports.GitStashManager = GitStashManager;`,
    patched: `exports.GitStashManager = GitStashManager;
exports.isReservedEntryName = isReservedEntryName;
exports.checkRefnameFormat = checkRefnameFormat;
exports.readPackedRefs = readPackedRefs;`,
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
    // A variable with no '=' read as the string 'true', the same as '= true'. Native keeps it
    // valueless: a boolean reads it as true, but a string such as \`checkout.defaultRemote\`
    // refuses it (\`config_error_nonbool\`). Upstream's own \`bool\` schema accepts a boolean.
    pristine: `    const [name, rawValue = 'true'] = matches.slice(1);
    return [name, parseValue(rawValue)]`,
    patched: `    const [name, rawValue] = matches.slice(1);
    // Waffle: a name with no '=' is valueless, which reads as boolean true, not the string.
    return [name, rawValue === undefined ? true : parseValue(rawValue)]`,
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
    // space, tab, LF and CR (refs/files-backend.c, ctype.c). Upstream also passed a symbolic
    // ref's target back through its revision lookup, so a target spelled like an object ID
    // resolved as that object, and a short target expanded to `refs/heads/<target>`. Native
    // `refs_resolve_ref_unsafe` reads the target as one exact ref name.
    pristine: `    visited = new Set(),
  }) {
    if (depth !== undefined) {
      depth--;
      if (depth === -1) {
        return ref
      }
    }

    // Is it a ref pointer?
    if (ref.startsWith('ref: ')) {
      ref = ref.slice('ref: '.length);
      return GitRefManager.resolve({ fs, gitdir, ref, depth, visited })
    }
    // Is it a complete and valid SHA?
    if (ref.length === 40 && /[0-9a-f]{40}/.test(ref)) {
      return ref
    }
    // We need to alternate between the file system and the packed-refs
    const packedMap = await GitRefManager.packedRefs({ fs, gitdir });
    // Look in all the proper paths, in this order
    const allpaths = refpaths(ref).filter(p => !GIT_FILES.includes(p)); // exclude git system files (#709)`,
    patched: `    visited = new Set(),
    // Waffle: a symbolic ref's target is one exact ref name, never a revision to look up.
    exact = false,
  }) {
    if (depth !== undefined) {
      depth--;
      if (depth === -1) {
        return ref
      }
    }

    // Is it a ref pointer?
    // Waffle: \`ref:\` then optional ASCII whitespace, as native Git reads it.
    if (ref.startsWith('ref:')) {
      ref = ref.slice('ref:'.length).replace(/^[\\t\\n\\r ]+/, '');
      return GitRefManager.resolve({ fs, gitdir, ref, depth, visited, exact: true })
    }
    // Is it a complete and valid SHA?
    if (!exact && ref.length === 40 && /[0-9a-f]{40}/.test(ref)) {
      return ref
    }
    // We need to alternate between the file system and the packed-refs
    const packedMap = await GitRefManager.packedRefs({ fs, gitdir });
    // Look in all the proper paths, in this order
    // Waffle: an exact target names only itself, and only when it is a ref name.
    const candidates = exact ? [ref].filter(checkRefnameFormat) : refpaths(ref);
    const allpaths = candidates.filter(p => !GIT_FILES.includes(p)); // exclude git system files (#709)`,
  },
  {
    pristine: `        visited.add(ref);
        return GitRefManager.resolve({
          fs,
          gitdir,
          ref: sha.trim(),`,
    patched: `        visited.add(ref);
        // Waffle: read the contents as native parse_loose_ref_contents does; see looseRefTarget.
        // Contents that are neither an object ID nor a symbolic ref make the ref broken.
        const target = looseRefTarget(sha);
        if (!target.startsWith('ref:') && !/^[0-9a-f]{40}$/.test(target)) {
          throw new NotFoundError(ref)
        }
        return GitRefManager.resolve({
          fs,
          gitdir,
          ref: target,`,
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

/** One upstream edit. `core` hunks exist only in the main entry, not in `managers`; a hunk
 * with `files` exists only in those files. */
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
