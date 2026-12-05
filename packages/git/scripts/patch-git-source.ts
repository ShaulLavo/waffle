import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    // Released in the turn the rename returns: the name is free for another command now.
    cache.heldFiles?.delete(lock);
    return ownStats(fs, filepath, ours)
  } finally {
    // Given up before it is removed, so a signal in between never removes another command's.
    cache.heldFiles?.delete(lock);
    if (!renamed) await promises.unlink(lock).catch(() => {});
  }
}

// Waffle: under the command's lock, replace the index through a temporary file and keep the lock.
async function replaceIndexHeld(fs, promises, filepath, bytes, cache) {
  const temporary = \`\${filepath}.waffle-new\`;
  let renamed = false;
  try {
    // The index lock guards this name, so it is held from the turn the write returns.
    await promises.writeFile(temporary, bytes);
    cache.heldFiles?.add(temporary);
    await promises.rename(temporary, filepath);
    renamed = true;
  } finally {
    cache.heldFiles?.delete(temporary);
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

// Waffle: what names the index file's contents, or null without an index.
async function indexChecksum(fs, filepath) {
  return indexIdentity(await fs.read(filepath))
}

// Waffle: an index's trailing SHA-1 names its contents. An index written with index.skipHash
// has an all-zero trailer, which names nothing: another writer's index, a split index included,
// can have one too. Such an index is named by the SHA-1 of all its bytes instead.
async function indexIdentity(bytes) {
  if (!bytes || bytes.length < 20) return null
  const tail = Buffer.from(bytes.subarray(bytes.length - 20)).toString('hex');
  return /^0+$/.test(tail) ? \`bytes:\${await shasum(bytes)}\` : tail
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
          index.insert({ filepath, oid: await entry.oid(), stats: await fs.lstat(path), replace: true });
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

// Waffle: native files_read_raw_ref (refs/files-backend.c, Git v2.56.0), the one loose ref
// reader for upstream's resolve and Waffle's own lookups, on the raw filesystem's promises.
// Returns the contents without trailing ASCII whitespace, or undefined when packed-refs decides:
// nothing at the path, or a directory there. A symbolic link whose target is a ref name under
// refs/ is a symbolic ref to that name, and any other link is read through. A link that cannot
// be read, or a path below a file, is a broken ref, '', which never falls back to packed-refs.
async function readLooseRef(promises, gitdir, ref) {
  const path = gitdir + '/' + ref;
  let stats;
  try {
    stats = await promises.lstat(path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    if (error && error.code === 'ENOTDIR') return ''
    throw error
  }
  if (stats.isDirectory()) return undefined
  const link = stats.isSymbolicLink();
  if (link) {
    const target = String(await promises.readlink(path));
    if (target.startsWith('refs/') && checkRefnameFormat(target)) return 'ref: ' + target
  }
  try {
    return String(await promises.readFile(path, 'utf8')).replace(/[\t\n\r ]+$/, '')
  } catch (error) {
    const code = error && error.code;
    // A file removed since lstat: native looks again and finds nothing there.
    if (!link && code === 'ENOENT') return undefined
    if (link && (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP')) return ''
    throw error
  }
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
    // none is there. As native is_packed_transaction_needed, only the named records are read
    // until one is found, so a malformed record elsewhere fails only a delete that rewrites the
    // file. Every kept record is written anew by write_packed_entry: a lowercase object ID, one
    // space and the name, and its peeled line if it had one. A broken name keeps its place with
    // a zero object ID and no peeled line. As native merges the sorted records with the sorted
    // deletions, each name removes one record: of two identical records, one stays.
    without(names) {
      if (!names.some(name => packedRefLookup(snapshot, name) !== undefined)) return null
      const pending = new Set(names);
      const kept = packedRefList(snapshot, '', true).filter(record => !pending.delete(record.name));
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
          (theIndexCache.checksums ??= new Map()).set(filepath, await indexIdentity(buffer));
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
  (cache.checksums ??= new Map()).set(filepath, await indexIdentity(rawIndexFile));`,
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
    // The work-tree walker entered every directory, a repository of its own included, so its
    // files read as the outer repository's: `status` listed them, `add` staged them as regular
    // files, and `stash push -u` saved them into the outer stash and deleted them. Native
    // `treat_directory` (dir.c) enters a directory the index has entries under; any other
    // directory holding a repository is one untracked entry that the untracked walk never
    // enters. Only the commands that list untracked entries ask `statusMatrix` for that; it
    // still walks what HEAD has inside, and every other walk looks inside as before, so an
    // incoming path there is checked against what the work tree holds.
    pristine: `function WORKDIR({ refresh = true } = {}) {
  const o = Object.create(null);
  Object.defineProperty(o, GitWalkSymbol, {
    value: function ({ fs, dir, gitdir, cache }) {
      return new GitWalkerFs({ fs, dir, gitdir, cache, refresh })`,
    patched: `function WORKDIR({ refresh = true, nested = false, held } = {}) {
  const o = Object.create(null);
  Object.defineProperty(o, GitWalkSymbol, {
    value: function ({ fs, dir, gitdir, cache }) {
      // Waffle: \`held\` keeps the walker, which statusMatrix asks for a staged file its
      // listing lacks; see _byName.
      const walker = new GitWalkerFs({ fs, dir, gitdir, cache, refresh, nested });
      if (held) held.walker = walker;
      return walker`,
  },
  {
    pristine: `class GitWalkerFs {
`,
    patched: `// Waffle: add the directories of \`path\` up to \`end\` and above it, stopping at one
// already there, whose own leading directories then are too.
function addDirectories(directories, path, end) {
  for (; end > 0 && !directories.has(path.slice(0, end)); end = path.lastIndexOf('/', end - 1)) {
    directories.add(path.slice(0, end));
  }
}

class GitWalkerFs {
`,
  },
  {
    pristine: `  constructor({ fs, dir, gitdir, cache, refresh = true }) {
    this.fs = fs;`,
    patched: `  constructor({ fs, dir, gitdir, cache, refresh = true, nested = false }) {
    // Waffle: list a repository inside the work tree as one entry; see readdir. The set holds
    // the directories inside such repositories that the walk entered, once there are any.
    this.nested = nested ? new Set() : undefined;
    this._enclosed = false;
    // The command's hooks, and core.ignoreCase once the root is read; see _treatDirectory.
    this._hooks = nested ? fs._original_unwrapped_fs?.waffleCommand : undefined;
    this._folds = false;
    // Each directory's listing, as a set and in lower case once _looksUp asks, the directories
    // a lookup by name has started in, and those whose lookup failed for another reason than a
    // missing file; see _looksUp.
    this._names = new Map();
    this._listed = new Map();
    this._lowered = new Map();
    this._probed = new Set();
    this._unsearchable = new Set();
    this._leading = new Map();
    this.fs = fs;`,
  },
  {
    // The marks readdir sets, declared with the others so every entry keeps one shape.
    pristine: `    this.ConstructEntry = class WorkdirEntry {
      constructor(fullpath) {
        this._fullpath = fullpath;`,
    patched: `    this.ConstructEntry = class WorkdirEntry {
      constructor(fullpath) {
        this._fullpath = fullpath;
        // Waffle: set by GitWalkerFs#readdir.
        this._inside = false;
        this._nested = false;
        this._walker = walker;`,
  },
  {
    pristine: `  async readdir(entry) {
    if ((await entry.type()) !== 'tree') return null
    const filepath = entry._fullpath;
`,
    patched: `  // Waffle: the index's gitlinks and the directories it has entries under, a gitlink's
  // included, read once per walk. With core.ignoreCase, names compare with ASCII letters
  // folded, as native's index lookups fold them (\`fspathcmp\`), and no other letter. Only a
  // directory that lists .git, or any directory with core.ignoreCase, needs them.
  _index(fold) {
    this._indexed ??= this._readIndex(fold);
    return this._indexed
  }

  _readIndex(fold) {
    const { fs, gitdir, cache } = this;
    const key = fold ? path => path.replace(/[A-Z]+/g, upper => upper.toLowerCase()) : path => path;
    return GitIndexManager.acquire({ fs, gitdir, cache }, async index => {
      const gitlinks = new Set();
      const directories = new Set();
      // With core.ignoreCase, the index's files by folded path; see _aliasesIndex.
      const files = fold ? new Set() : undefined;
      for (const [name, entry] of index.entriesMap) {
        const path = key(name);
        const gitlink = entry.mode === 0o160000;
        if (gitlink) gitlinks.add(path);
        else if (files) files.add(path);
        addDirectories(directories, path, gitlink ? path.length : path.lastIndexOf('/'));
      }
      return { gitlinks, directories, key, files }
    })
  }

  // Waffle: whether statusMatrix looks up a staged file the listing lacks by its own name, as
  // native lstats every index entry (\`check_removed\`). The walk already listed its directory:
  // one that lists anything is searchable, or the walk's own lstat of those entries fails, so
  // only a name the listing has under other case is looked up. A directory that lists nothing,
  // or was not listed, has its first such file looked up, to learn whether it can be searched.
  // Synchronous, so a file it skips costs the walk no lstat and no promise.
  _looksUp(filepath) {
    const end = filepath.lastIndexOf('/');
    const parent = end < 0 ? '.' : filepath.slice(0, end);
    // A listed directory lacks the name itself, so only the name can be listed under other case.
    if (this._names.get(parent)?.length) {
      return this._folded(parent).has(filepath.slice(end + 1).toLowerCase())
    }
    // The nearest directory above it that the walk listed lacks the next component, so the file
    // is gone unless that component is listed under other case, or the directory lists nothing
    // and may not be searchable.
    const above = this._listedAbove(parent);
    if (this._names.get(above)?.length || this._probed.has(above)) return this._mayAlias(filepath)
    this._probed.add(above);
    return true
  }

  // Waffle: \`directory\` or the nearest directory above it that the walk listed.
  _listedAbove(directory) {
    let at = directory;
    while (at !== '.' && !this._names.has(at)) {
      const end = at.lastIndexOf('/');
      at = end < 0 ? '.' : at.slice(0, end);
    }
    return at
  }

  // Waffle: the work-tree entry of a staged file the listing lacks, found by its own name, which
  // a case-insensitive filesystem finds under the name it stores: HEAD's \`N\` stored as \`n\`, or
  // a file under \`D/\` stored in \`d/\`. Like native, a leading symbolic link makes it gone. An
  // error other than a missing file marks its directory for _dropUnreadable.
  async _byName(filepath) {
    let stats;
    try {
      stats = await this.fs.lstat(join(this.dir, filepath));
    } catch {
      // Without the command's hooks, as in a library call, the path counts as missing.
      const end = filepath.lastIndexOf('/');
      const parent = end < 0 ? '.' : filepath.slice(0, end);
      if (this._hooks) this._unsearchable.add(this._listedAbove(parent));
      return null
    }
    if (!stats) return null
    for (let at = filepath.indexOf('/'); at > 0; at = filepath.indexOf('/', at + 1)) {
      if (!(await this._leadsTo(filepath.slice(0, at)))) return null
    }
    return new this.ConstructEntry(filepath)
  }

  // Waffle: the rows, after each staged file missing from a directory whose lookup by name
  // failed is looked up again. One that fails for another reason than a missing file (upstream's
  // lstat gives null for ENOENT and ENOTDIR, native's \`is_missing_file_error\`) has no work-tree
  // side, as native's \`run_diff_files\` reports it and moves on: its row keeps its staged change,
  // with the work tree taken as matching the index, and an unchanged one is dropped. \`report\`,
  // or else the command's hook, which prints \`perror\` style, is told each failure in index
  // order, by bytes, where the walk puts \`D/f\` before \`D.note/f\`. Other files skipped the
  // lookup, so this runs only after the walk.
  async _dropUnreadable(rows, report = (path, error) => this._hooks.unreadable(path, error)) {
    if (!this._unsearchable.size) return rows
    const kept = [];
    const unreadable = [];
    for (const row of rows) {
      const error = await this._unreadable(row);
      if (error) unreadable.push([row[0], error]);
      if (!error) kept.push(row);
      else if (row[3] !== 1) kept.push([row[0], row[1], 2, 2]);
    }
    unreadable.sort(([left], [right]) => compareStrings(left, right));
    for (const [filepath, error] of unreadable) await report(filepath, error);
    return kept
  }

  // Waffle: whether \`filepath\` is below a directory whose lookup by name failed.
  _below(filepath) {
    if (this._unsearchable.has('.')) return true
    for (let end = filepath.indexOf('/'); end > 0; end = filepath.indexOf('/', end + 1)) {
      if (this._unsearchable.has(filepath.slice(0, end))) return true
    }
    return false
  }

  // Waffle: the error a staged file missing from an unsearchable directory fails with, if any.
  async _unreadable([filepath, , workdir, stage]) {
    if (workdir !== 0 || stage === 0) return undefined
    if (!this._below(filepath)) return undefined
    return this.fs.lstat(join(this.dir, filepath)).then(() => undefined, error => error)
  }

  // Waffle: whether the first component of \`filepath\` that its directory does not list is
  // listed there under other case. A directory the walk did not list may hold anything.
  _mayAlias(filepath) {
    let start = 0;
    for (let end = filepath.indexOf('/'); ; end = filepath.indexOf('/', start)) {
      const directory = start ? filepath.slice(0, start - 1) : '.';
      const names = this._names.get(directory);
      const name = filepath.slice(start, end < 0 ? undefined : end);
      if (!names) return true
      if (!this._exact(directory).has(name)) return this._folded(directory).has(name.toLowerCase())
      if (end < 0) return false
      start = end + 1;
    }
  }

  // Waffle: a listed directory's names, as listed and in lower case, each built once per walk
  // when a lookup first asks, so each check is one set lookup.
  _exact(directory) {
    let exact = this._listed.get(directory);
    if (exact) return exact
    exact = new Set(this._names.get(directory));
    this._listed.set(directory, exact);
    return exact
  }

  _folded(directory) {
    let folded = this._lowered.get(directory);
    if (folded) return folded
    folded = new Set(this._names.get(directory).map(name => name.toLowerCase()));
    this._lowered.set(directory, folded);
    return folded
  }

  // Waffle: whether \`path\` is a directory, not a link to one, cached for the walk.
  _leadsTo(path) {
    let found = this._leading.get(path);
    if (found) return found
    found = this.fs.lstat(join(this.dir, path)).then(
      stats => !!stats && stats.isDirectory(),
      () => false
    );
    this._leading.set(path, found);
    return found
  }

  // Waffle: with core.ignoreCase, whether an untracked file is an index entry's under other
  // ASCII case, which native's untracked walk skips (\`index_file_exists\` with \`ignore_case\`);
  // the entry's own row finds the file through _byName.
  async _aliasesIndex(entry) {
    const { files, key } = await this._index(true);
    if (!files.has(key(entry._fullpath))) return false
    return (await entry.type()) !== 'tree'
  }

  // Waffle: whether a listing has .git, under any ASCII case with core.ignoreCase.
  _listsGit(names, fold) {
    if (names.includes('.git')) return true
    return fold && names.some(name => /^\.[gG][iI][tT]$/.test(name))
  }

  // Waffle: mark a directory that holds a repository of its own and the index has nothing under.
  async _nestedEntry(entry) {
    const filepath = entry._fullpath;
    const { directories, key } = await this._index(this._folds);
    if (directories.has(key(filepath))) return
    if (!(await this._hooks.nestedRepository(join(this.dir, filepath)))) return
    entry._nested = true;
    this._enclose(filepath);
  }

  // Waffle: a directory whose entries statusMatrix lists only where HEAD has them.
  _enclose(filepath) {
    if (!this.nested) return
    this.nested.add(filepath);
    this._enclosed = true;
  }

  // Waffle: native treat_directory. A directory the index has a gitlink for is that one entry,
  // whose files are listed only where HEAD has them: statusMatrix marks it from the staged
  // entry, and with core.ignoreCase a spelling the index does not have is found here. One the
  // index has nothing under that holds a repository of its own (the nestedRepository hook) is
  // one untracked entry. Native stats \`.git\`, which a case-insensitive filesystem finds under
  // any case. This and the methods it calls stay out of readdir, which every entry runs, so
  // the JIT compiles less for each walk.
  async _treatDirectory(entry, names) {
    const filepath = entry._fullpath;
    // The root reads core.ignoreCase, so a bad value fails the walk as native's config read
    // fails the command, whatever the work tree holds. Not the constructor: the other walkers'
    // reads have started by then, and a throw there would leave them unawaited.
    if (filepath === '.') {
      this._folds = !!this._hooks?.ignoreCase;
      return
    }
    if (entry._inside) return this._enclose(filepath)
    if (!this._hooks) return
    if (this._folds) {
      const { gitlinks, key } = await this._index(true);
      if (gitlinks.has(key(filepath))) return this._enclose(filepath)
    }
    if (this._listsGit(names, this._folds)) await this._nestedEntry(entry);
  }

  // Waffle: an entry inside a repository the work tree holds or under a gitlink, which
  // statusMatrix lists only where HEAD has it.
  _markInside(entry) {
    const filepath = entry._fullpath;
    const slash = filepath.lastIndexOf('/');
    if (slash > 0 && this.nested.has(filepath.slice(0, slash))) entry._inside = true;
  }

  // Waffle: statusMatrix's row for a repository inside the work tree, and whether it stands
  // alone: none where the index has a gitlink, or where ignore rules hide it as they hide an
  // untracked directory, whatever HEAD has under it. Beside a file HEAD or the index has at its
  // path, that file keeps its own row. Kept out of statusMatrix's map, which every entry runs.
  async _nestedRow(filepath, head, stage, ignored) {
    if (stage && (await stage.type()) === 'commit') return undefined
    const { fs, dir, gitdir } = this;
    const path = \`\${filepath}/\`;
    if (!ignored && (await GitIgnoreManager.isIgnored({ fs, dir, gitdir, filepath: path }))) {
      return undefined
    }
    return { row: [path, 0, 2, 0], alone: !stage && (!head || (await head.type()) !== 'blob') }
  }

  async readdir(entry) {
    // Waffle: see _markInside.
    if (this._enclosed) this._markInside(entry);
    if ((await entry.type()) !== 'tree') return null
    const filepath = entry._fullpath;
`,
  },
  {
    // Only a directory that lists `.git` can hold a repository, so no other pays for the check.
    // It follows the metadata hunk above, which keeps these two lines.
    pristine: `    const names = await fs.readdir(join(dir, filepath));
    if (names === null) return null
`,
    patched: `    const names = await fs.readdir(join(dir, filepath));
    if (names === null) return null
    // Waffle: kept for _byName.
    this._names.set(filepath, names);
    // Waffle: see _treatDirectory, which only these directories need.
    const treat = filepath === '.' || entry._inside || this._folds || names.includes('.git');
    if (this.nested && treat) await this._treatDirectory(entry, names);
`,
  },
  {
    pristine: `    return await _walk({
      fs,
      cache,
      dir,
      gitdir: updatedGitdir,
      trees: [TREE({ ref }), WORKDIR({ refresh }), STAGE()],
      map: async function (filepath, [head, workdir, stage]) {`,
    patched: `    // Waffle: the work-tree walker, which map asks for a staged file it did not list.
    const workdirWalk = {};
    const rows = await _walk({
      fs,
      cache,
      dir,
      gitdir: updatedGitdir,
      trees: [TREE({ ref }), WORKDIR({ refresh, nested, held: workdirWalk }), STAGE()],
      // Waffle: map may give two rows, a tracked path's and the repository's now at it, as an
      // array of rows rather than one row, which starts with its path.
      reduce: async (parent, children) => {
        const rows = flat(children);
        if (parent === undefined) return rows
        if (typeof parent[0] === 'string') rows.unshift(parent);
        else rows.unshift(...parent);
        return rows
      },
      map: async function (filepath, [head, workdir, stage]) {
        // Waffle: inside a repository the work tree holds, only what HEAD has is listed.
        if (!head && !stage && workdir?._inside) return null
        // Waffle: with core.ignoreCase, an index entry's file listed under another ASCII case;
        // see GitWalkerFs#_aliasesIndex.
        const folds = !head && !stage && workdir?._walker._folds;
        if (folds && (await workdir._walker._aliasesIndex(workdir))) return null`,
    core: true,
  },
  {
    pristine: `    })
  } catch (err) {
    err.caller = 'git.statusMatrix';`,
    patched: `    });
    // Waffle: see GitWalkerFs#_dropUnreadable.
    return await workdirWalk.walker._dropUnreadable(rows, unreadable)
  } catch (err) {
    err.caller = 'git.statusMatrix';`,
    core: true,
  },
  {
    // An untracked repository is a row named with its '/', as native lists it, so `status`
    // prints `?? sub/`, `add` stages a gitlink and `stash push -u` leaves it. It stands beside
    // what HEAD or the index still has at its path: a tree's files, a gitlink, or a file it
    // replaced, which keeps its own row.
    pristine: `        // Late filter against file names
        if (filter) {
          if (!filter(filepath)) return
        }

        const [headType, workdirType, stageType] = await Promise.all([`,
    patched: `        // Late filter against file names
        if (filter) {
          if (!filter(filepath)) return
        }

        // Waffle: a repository inside the work tree; see GitWalkerFs#_nestedRow.
        const walker = workdir?._nested && workdir._walker;
        const nested = walker && (await walker._nestedRow(filepath, head, stage, shouldIgnore));
        if (nested && nested.alone) return nested.row

        let [headType, workdirType, stageType] = await Promise.all([`,
    core: true,
  },
  {
    // A gitlink's directory is a submodule's work tree. With \`nested\`, as native's untracked
    // walk never enters one, the walk lists only what HEAD has under it, as under a repository
    // the index has nothing under. Its own row and HEAD's rows are as before.
    pristine: `        const isBlob = [headType, workdirType, stageType].includes('blob');`,
    patched: `        // Waffle: a staged file the work-tree listing lacks; see GitWalkerFs#_byName.
        if (!workdir && stageType === 'blob' && workdirWalk.walker._looksUp(filepath)) {
          workdir = await workdirWalk.walker._byName(filepath);
          workdirType = workdir ? await workdir.type() : undefined;
        }
        // Waffle: a staged gitlink; see GitWalkerFs#readdir.
        if (stageType === 'commit' && workdir) workdir._walker._enclose(filepath);
        const isBlob = [headType, workdirType, stageType].includes('blob');`,
    core: true,
  },
  {
    pristine: `        result.shift(); // remove leading undefined entry
        return [filepath, ...result]`,
    patched: `        result.shift(); // remove leading undefined entry
        // Waffle: a file HEAD or the index has where a repository now is keeps its own row.
        if (nested) return [[filepath, ...result], nested.row]
        return [filepath, ...result]`,
    core: true,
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
    // Waffle reads packed-refs, checks ref names and edits config with the core entry's copies,
    // so the managers entry's copies, which only its GitRefManager uses, drop out of the bundle.
    pristine: `writeRef, writeTag, writeTree };`,
    patched: `writeRef, writeTag, writeTree, GitConfigManager, checkRefnameFormat, readLooseRef, readPackedRefs, packIndexObjects };`,
    only: ["index.js"],
  },
  {
    pristine: `exports.version = version;`,
    patched: `exports.version = version;
exports.GitConfigManager = GitConfigManager;
exports.checkRefnameFormat = checkRefnameFormat;
exports.readLooseRef = readLooseRef;
exports.readPackedRefs = readPackedRefs;
exports.packIndexObjects = packIndexObjects;`,
    only: ["index.cjs"],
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
    // The ignore rules see an untracked repository as the directory it is, so `sub/` or an
    // ignored directory above it hides it, as native's excluded `path_untracked` is. It applies
    // after the gitdir hunk above, which rewrites the lines before its `filepath`.
    pristine: `              filepath,
            });
            if (isIgnored) {
              return null
            }`,
    patched: `              filepath: workdir._nested ? \`\${filepath}/\` : filepath,
            });
            if (isIgnored) {
              return null
            }`,
    core: true,
  },
  {
    // node-ignore matches without case by default, so an exclude `N` ignored an untracked `n`
    // whatever `core.ignoreCase` said. Native matches exclude patterns without case only with
    // `core.ignoreCase` (dir.c, `WM_CASEFOLD` when `ignore_case`).
    pristine: `    let ignoredStatus = false;
    for (const [index, p] of pairs.entries()) {
      const file = await fs.read(p.gitignore, 'utf8');
      const ign = ignore();`,
    patched: `    let ignoredStatus = false;
    // Waffle: patterns match without case only with core.ignoreCase, as in native Git. The
    // command parses it as native does, when first asked.
    const waffleCommand = fs._original_unwrapped_fs?.waffleCommand;
    const ignorecase = waffleCommand
      ? waffleCommand.ignoreCase
      : (await (await GitConfigManager.get({ fs, gitdir })).get('core.ignorecase')) === true;
    for (const [index, p] of pairs.entries()) {
      const file = await fs.read(p.gitignore, 'utf8');
      const ign = ignore({ ignorecase });`,
  },
  {
    // Writing a config section did not escape its subsection, so a branch named `a"b` wrote
    // `[branch "a"b"]`, which native Git cannot parse. The reader already unescapes `\x`.
    // Every header Waffle writes goes through \`sectionHeader\`.
    pristine: `        if (subsection != null) {
          return \`[\${section} "\${subsection}"]\`
        }
        return \`[\${section}]\``,
    patched: `        return sectionHeader(section, subsection)`,
  },
  {
    pristine: `const lower = text => {`,
    patched: `// Waffle: a section header as native store_create_section writes it, escaping '"' and
// '\\\\' in the subsection.
const sectionHeader = (section, subsection) => {
  if (subsection == null) return \`[\${section}]\`
  return \`[\${section} "\${subsection.replace(/["\\\\]/g, '\\\\$&')}"]\`
};

const lower = text => {`,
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
    // The third element says whether the value continues on the next line; see continues.
    if (rawValue === undefined) return [name, true, null]
    return [name, parseValue(rawValue), continues(rawValue)]`,
  },
  {
    // The helpers for continued values; see the config reader's line hunk.
    pristine: `const ESCAPED_CHARS = new Map([`,
    patched: `// Waffle: whether a value continues past the end of this line, as native parse_value
// reads it: the line ends in a backslash that is neither escaped nor in a comment. A backslash before
// any other byte is an escape, so a space after the backslash ends the value. \`inQuotes\` is
// whether the line starts inside quotes. Returns null when the value ends on this line, else
// whether the next line starts inside quotes.
const continues = (rawValue, inQuotes = false) => {
  for (let i = 0; i < rawValue.length; i++) {
    const c = rawValue[i];
    if (c === '\\\\') {
      if (i === rawValue.length - 1) return { inQuotes }
      i++;
    } else if (c === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (c === '#' || c === ';')) {
      return null
    }
  }
  return null
};

// Waffle: whether a line, without its leading whitespace and CR, holds a variable whose value
// continues.
const continuedValue = text => {
  const section = extractSectionLine(text);
  const variable = section ? section[2] : extractVariableLine(text);
  return variable == null ? null : variable[2]
};

// Waffle: the line at lines[index], trimmed of ASCII whitespace, joined with the lines its
// value continues onto as written, the backslash and newline kept for the value parser, and
// the number of lines it takes. Each line is scanned once, from the quoting the line above left.
// A CR before the newline is dropped, as native get_next_char reads CRLF as LF. A continuation
// at the end of the file takes one more line and ends the value, as native's reader counts a
// line and returns a newline there.
const logicalLine = (lines, index, first) => {
  const parts = [first.replace(/^[\\t\\r ]+|[\\t\\r ]+$/g, '')];
  let state = continuedValue(first.replace(/^[\\t\\r ]+/, '').replace(/\\r$/, ''));
  while (state) {
    const next = (lines[index + parts.length] ?? '').replace(/\\r$/, '');
    parts.push(next);
    state = continues(next, state.inQuotes);
  }
  return { text: parts.join('\\n'), count: parts.length }
};

// Waffle: native section_name_match (config.c): whether a line starting with '[' names the
// section \`name\`, such as \`branch.side\`, in its first header, case and all. A space starts the
// quoted subsection, in which a backslash escapes the next byte; spaces may follow its closing
// quote. So \`[branch.side]\` and \`[branch "side" ]\` match, and \`[branch "a]b"]\` names no
// section, since the header ends at its first unescaped \`]\`.
const sectionNameMatch = (line, name) => {
  const space = c => c === ' ' || c === '\\t' || c === '\\n' || c === '\\r';
  let i = 1;
  let j = 0;
  let dot = false;
  for (; i < line.length && line[i] !== ']'; i++) {
    if (!dot && space(line[i])) {
      dot = true;
      if (name[j++] !== '.') break
      for (i++; space(line[i]); i++);
      if (line[i] !== '"') break
      continue
    }
    if (line[i] === '\\\\' && dot) {
      i++;
    } else if (line[i] === '"' && dot) {
      for (i++; space(line[i]); i++);
      break
    }
    if (line[i] !== name[j++]) break
  }
  return line[i] === ']' && j === name.length
};

// Waffle: what native's config parser reads a parsed line as, for emptiedSection: blank space,
// a comment, a variable, or a header of the section \`sectionPath\` names (keys) or of another,
// either alone or followed by a variable. A header followed by a comment or by more headers
// counts as a comment, which keeps the section.
const configEvent = (config, sectionPath) => {
  if (!config.isSection && config.name != null) return 'entry'
  const keys = getPath(config.section, config.subsection, null) === sectionPath;
  const header = keys ? 'keys' : 'other';
  const headerEntry = keys ? 'keysEntry' : 'otherEntry';
  // A line set wrote holds one header, alone or with one variable.
  if (config.modified) return config.name == null ? header : headerEntry
  const text = config.line.replace(/^\\uFEFF/, '').replace(/^[\\t\\n\\r ]+|[\\t\\n\\r ]+$/g, '');
  if (!config.isSection) return text === '' ? 'space' : 'comment'
  const rest = text.slice((SECTION_LINE_REGEX.exec(text)?.[0] ?? '').length);
  if (rest === '') return header
  if (config.name == null || rest.startsWith('[')) return 'comment'
  return headerEntry
};

// Waffle: whether a parsed line is a header or a variable of the section \`sectionPath\` names.
// A line's path is its section's, and a variable's adds its name, so most lines fail the prefix
// test without building a string.
const inSection = (config, sectionPath) => {
  const path = config.path;
  if (typeof path !== 'string' || !path.startsWith(sectionPath)) return false
  if (path.length === sectionPath.length) return config.isSection === true
  return config.name != null && path === \`\${sectionPath}.\${config.name.toLowerCase()}\`
};

// Waffle: native maybe_remove_section (config.c). When the variable at \`index\` is its
// section's only one and no comment is in or next to the section, unsetting it removes the
// section: the entries [begin, end), from just after the variable or other section before it,
// through the blank lines before the next other section or the end. Otherwise null.
const emptiedSection = (entries, index, sectionPath) => {
  let seen = entries[index].isSection;
  if (seen && configEvent(entries[index], sectionPath) !== 'keysEntry') return null
  let begin = 0;
  for (let j = index - 1; j >= 0; j--) {
    const event = configEvent(entries[j], sectionPath);
    if (event === 'comment') return null
    if (event === 'space') continue
    if (event === 'keys') {
      seen = true;
      continue
    }
    // A variable above this one in its section keeps the section.
    if (event !== 'other' && !seen) return null
    begin = j + 1;
    break
  }
  let end = index + 1;
  for (; end < entries.length; end++) {
    const event = configEvent(entries[end], sectionPath);
    if (event === 'other' || event === 'otherEntry') break
    if (event !== 'space' && event !== 'keys') return null
  }
  return [begin, end]
};

const ESCAPED_CHARS = new Map([`,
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
    // Upstream read a loose ref through any symbolic link and fell back to packed-refs whenever
    // the read failed, so a link-form symbolic ref resolved to whatever its literal path named,
    // and a dangling link let the packed record show through. See readLooseRef.
    pristine: `          (await fs.read(\`\${gitdir}/\${ref}\`, { encoding: 'utf8' })) ||
          packedMap.get(ref)`,
    patched: `          (await readLooseRef(fs._original_unwrapped_fs.promises ?? fs._original_unwrapped_fs, gitdir, ref)) ??
          packedMap.get(ref)`,
  },
  {
    // The config reader trimmed each line with `String#trim`, so a value ending in U+2028 or
    // U+2029, such as `branch.tail<U+2029>.merge`, read back without it. Native config.c skips
    // only Git's ASCII `isspace` around names and values. `String#trim` also hid a leading
    // UTF-8 BOM, which native skips; once the trim was ASCII-only, a BOM before the first
    // section hid that section, so the BOM is skipped explicitly. The line itself keeps it.
    //
    // Upstream also read every line alone, so a value ending in a backslash, such as
    // `x = format:%H\` above `%s`, kept the backslash and the next line was read as a line of
    // its own. Native `parse_value` reads a backslash before a newline as a continuation, inside
    // quotes or not, but not in a comment. Such a value is one entry holding all its lines.
    pristine: `      ? text.split('\\n').map(line => {
          let name = null;
          let value = null;

          const trimmedLine = line.trim();`,
    patched: `      ? text.split('\\n').map((line, index, lines) => {
          let name = null;
          let value = null;

          // Waffle: a line the continued value above it took.
          if (joined > 0) {
            joined--;
            return null
          }
          // Waffle: skip a leading UTF-8 BOM, and trim only ASCII whitespace, as native Git does.
          const unmarked = index === 0 ? line.replace(/^\\uFEFF/, '') : line;
          const logical = logicalLine(lines, index, unmarked);
          joined = logical.count - 1;
          // Waffle: a value the file ends inside, which the next line written after it joins.
          if (index + logical.count > lines.length) open = true;
          line = lines.slice(index, index + logical.count).join('\\n');
          const trimmedLine = logical.text;`,
  },
  {
    pristine: `    let subsection = null;
    this.parsedConfig = text`,
    patched: `    let subsection = null;
    // Waffle: how many lines after this one a continued value still holds.
    let joined = 0;
    let open = false;
    this.parsedConfig = text`,
  },
  {
    pristine: `        })
      : [];`,
    patched: `        })
          .filter(Boolean)
      : [];`,
  },
  {
    // The config parser split the file's final newline into an empty last line that belonged to
    // the last section. Deleting that section dropped the newline, and a new section went after
    // the empty line, so the file gained a blank line and lost its final newline. Native Git
    // ends every line it writes with LF and removes a section through its last line.
    // It follows the continuation hunk, whose patched line it changes.
    pristine: `    this.parsedConfig = text
      ? text.split('\\n').map((line, index, lines) => {`,
    patched: `    // Waffle: the final newline ends the last line; it is not an empty line of its own.
    this.parsedConfig = text
      ? text.replace(/\\n$/, '').split('\\n').map((line, index, lines) => {`,
  },
  {
    // Anchored on the end of toString alone, so it applies whatever the hunks above write for a
    // section header. A last line the file did not end with LF keeps its bytes while it stays
    // the last line and unchanged, as native rewrites only the lines it changes.
    pristine: `      })
      .join('\\n')
  }`,
    patched: `      })
      // Waffle: end every line with LF, as native Git writes it, except an unchanged last line
      // that had none.
      .map((line, index, lines) => {
        const entry = this.parsedConfig[index];
        const kept = index === lines.length - 1 && entry.unterminated && !entry.modified;
        return kept ? line : line + '\\n'
      })
      .join('')
  }`,
  },
  {
    pristine: `      : [];
  }

  static from(text) {`,
    patched: `      : [];
    // Waffle: a last line the file did not end with LF; see toString.
    const last = this.parsedConfig[this.parsedConfig.length - 1];
    if (last && !text.endsWith('\\n')) last.unterminated = true;
    // Waffle: the last entry, while its value runs to the end of the file; see set.
    this._open = open ? last : undefined;
  }

  static from(text) {`,
  },
  {
    // The section header's comment used `.`, which stops at U+2028 and U+2029, so a header
    // such as `[checkout] # a<U+2028>b` was not a header and its variables joined the section
    // above. Native `get_base_var` ends a header at its `]`, and `parse_source` then reads the
    // rest of the line: nothing, a comment, another header, or one variable, as in
    // `[remote "origin"] fetch = x` or `[core][user] name = x`. Upstream refused such a line as
    // a header, so the variable was lost and the ones below it joined the section above.
    pristine: `const SECTION_LINE_REGEX =
  /^\\[([A-Za-z0-9-.]+)(?:[ \\t]+"((?:[^"\\\\]|\\\\.)*)")?\\][ \\t]*(?:[#;].*)?$/;`,
    patched: `// Waffle: one header, which ends at \`]\`; the rest of the line follows it.
const SECTION_LINE_REGEX =
  /^\\[([A-Za-z0-9-.]+)(?:[ \\t]+"((?:[^"\\\\]|\\\\.)*)")?\\][ \\t]*/;`,
  },
  {
    pristine: `const extractSectionLine = line => {
  const matches = SECTION_LINE_REGEX.exec(line);
  if (matches != null) {
    const [section, subsection] = matches.slice(1);
    // Like canonical git, drop the backslash of an escaped character
    return [section, subsection && subsection.replace(/\\\\(.)/g, '$1')]
  }
  return null
};`,
    patched: `// Waffle: every header on the line, then a comment or one variable, as native
// parse_source reads it. The last header owns the variable. Returns [section, subsection,
// variable].
const extractSectionLine = line => {
  const headers = [];
  let rest = line;
  for (let matches = SECTION_LINE_REGEX.exec(rest); matches != null; ) {
    // Like canonical git, drop the backslash of an escaped character
    headers.push([matches[1], matches[2] && matches[2].replace(/\\\\(.)/g, '$1')]);
    rest = rest.slice(matches[0].length);
    matches = SECTION_LINE_REGEX.exec(rest);
  }
  if (headers.length === 0) return null
  const ends = /^(?:[#;]|$)/.test(rest);
  const variable = ends ? null : extractVariableLine(rest);
  if (!ends && variable === null) return null
  return headers[headers.length - 1].concat([variable])
};`,
  },
  {
    pristine: `          if (isSection) {
            ;[section, subsection] = extractedSection;
          } else {`,
    patched: `          if (isSection) {
            ;[section, subsection] = extractedSection;
            // Waffle: a variable on the header's line belongs to that section.
            if (extractedSection[2]) [name, value] = extractedSection[2];
          } else {`,
  },
  {
    pristine: `          return { line, isSection, section, subsection, name, value, path }`,
    // \`span\` is how many lines the entry took, past the end of the file included.
    patched: `          const span = logical.count;
          return { line, isSection, section, subsection, name, value, path, span }`,
  },
  {
    // Removing a section dropped every entry whose own section matched. Native
    // `repo_config_copy_or_rename_section_in_file` works by line: a line starting with `[`
    // begins removal when `section_name_match` finds the section's name in its first header,
    // and ends it otherwise. So `[branch "side"]` followed by `[user][user] name = x` keeps the
    // identity, and `[user][branch "side"] remote = .` is kept with the lines below it. It reads
    // lines as written, so a header line a continued value holds still ends or begins removal,
    // and each kept line keeps its own line ending.
    pristine: `  async deleteSection(section, subsection) {
    this.parsedConfig = this.parsedConfig.filter(
      config =>
        !(config.section === section && config.subsection === subsection)
    );
  }`,
    patched: `  async deleteSection(section, subsection) {
    // Waffle: by line as written, each with its LF, from a line whose first header names the
    // section to the next line starting with '['; what is left is read again.
    const name = subsection == null ? section : \`\${section}.\${subsection}\`;
    let removing = false;
    const lines = this.toString().match(/[^\\n]*\\n|[^\\n]+$/g) ?? [];
    const kept = lines.filter(line => {
      const start = line.replace(/^[\\t\\n\\r ]+/, '');
      if (!start.startsWith('[')) return !removing
      removing = sectionNameMatch(start, name);
      return !removing
    });
    const written = new GitConfig(kept.join(''));
    this.parsedConfig = written.parsedConfig;
    this._open = written._open;
  }`,
  },
  {
    // A header line that also holds a variable is one entry, so writing that variable keeps the
    // header, removing it leaves the header, and a new variable in its section goes below it.
    pristine: `      if (configIndex !== -1) {
        this.parsedConfig.splice(configIndex, 1);
      }`,
    patched: `      if (configIndex !== -1) {
        // Waffle: a section left empty goes, as in native Git; see emptiedSection.
        const emptied = emptiedSection(this.parsedConfig, configIndex, sectionPath);
        // Waffle: a header line keeps its header when its variable goes.
        const config = this.parsedConfig[configIndex];
        if (emptied) {
          // Waffle: native keeps the byte order mark that starts the file, and its line.
          const bom = emptied[0] === 0 && this.parsedConfig[0].line?.startsWith('\uFEFF');
          const kept = bom ? [{ line: '\uFEFF' }] : [];
          this.parsedConfig.splice(emptied[0], emptied[1] - emptied[0], ...kept);
        } else if (config.isSection) {
          this.parsedConfig[configIndex] = Object.assign({}, config, {
            name: null,
            value: null,
            path: sectionPath,
            modified: true,
          });
        } else {
          this.parsedConfig.splice(configIndex, 1);
        }
      }`,
  },
  {
    // Upstream found the section's first header and put a new variable right below it, so
    // `checkout` wrote `merge` before `remote` to keep native's order. Native
    // `git_config_set_multivar_in_file` puts it after the last header or variable of the
    // section's last occurrence, above the comments and blank lines that follow, so the one scan
    // looks for that line from the end: a header line, whether or not it also holds a variable,
    // or a variable. Writing in native's order also loses what native loses: after a final
    // `name = End\\`, the first new header continues that value.
    pristine: `        const sectionIndex = this.parsedConfig.findIndex(
          config => config.path === sectionPath
        );`,
    patched: `        // Waffle: the section's last line, where native Git adds a variable.
        let sectionIndex = this.parsedConfig.length - 1;
        while (sectionIndex >= 0 && !inSection(this.parsedConfig[sectionIndex], sectionPath)) {
          sectionIndex--;
        }`,
  },
  {
    pristine: `      .map(({ line, section, subsection, name, value, modified = false }) => {
        if (!modified) {
          return line
        }
        if (name != null && value != null) {
          return \`\\t\${name} = \${serializeValue(value)}\`
        }`,
    patched: `      .map(({ line, isSection, section, subsection, name, value, modified = false }) => {
        if (!modified) {
          return line
        }
        // Waffle: a header line that also held a variable keeps its header, written as a new
        // section is.
        if (isSection && name != null && value != null) {
          const header = sectionHeader(section, subsection);
          return \`\${header}\\n\\t\${name} = \${serializeValue(value)}\`
        }
        if (name != null && value != null) {
          return \`\\t\${name} = \${serializeValue(value)}\`
        }`,
  },
  {
    // Library callers queue several changes on one parsed config and save once, as `addRemote`
    // (url, then fetch) and `checkout` with a remote (remote, then merge) do. Native writes each
    // key in a pass of its own that reads the file as the last pass left it. After a final
    // `name = End\\`, the first new header continues that value, so native's second pass finds
    // no section and adds a header of its own, which keeps the second key. A change after one
    // that wrote below such a value reads the config as written so far, so a batch gives
    // native's bytes. Any other parsed state is what a read would give back, so it is kept.
    pristine: `  async set(path, value, append = false) {
`,
    patched: `  async set(path, value, append = false) {
    // Waffle: read the config as the changes before this one wrote it, which differs only once
    // a line follows a value the file ended inside.
    if (this._open && this.parsedConfig[this.parsedConfig.length - 1] !== this._open) {
      const written = new GitConfig(this.toString());
      this.parsedConfig = written.parsedConfig;
      this._open = written._open;
    }
`,
  },
  {
    // Native \`install_branch_config\` sets \`remote\`, removes \`merge\` and adds the new one,
    // so an old \`merge\` goes and the new one follows \`remote\`. A single-value set or unset
    // leaves a variable with several values as it is (native warns), and the new \`merge\` is
    // added below the section's last line either way.
    pristine: `      await config.set(\`branch.\${ref}.remote\`, remote);
      await config.set(\`branch.\${ref}.merge\`, \`refs/heads/\${ref}\`);`,
    patched: `      // Waffle: as native install_branch_config writes it; see above.
      const single = async path => (await config.getall(path)).length < 2;
      if (await single(\`branch.\${ref}.remote\`)) {
        await config.set(\`branch.\${ref}.remote\`, remote);
      }
      if (await single(\`branch.\${ref}.merge\`)) {
        await config.set(\`branch.\${ref}.merge\`, undefined);
      }
      await config.append(\`branch.\${ref}.merge\`, \`refs/heads/\${ref}\`);`,
    core: true,
  },
  {
    // Upstream \`append\` put the new value right below the variable's last value. Native
    // \`git config --add\` (\`CONFIG_REGEX_NONE\`) matches no existing value, so it writes the
    // value where a new variable goes, below the last line of the section's last occurrence.
    pristine: `      if (configIndex !== -1) {
        const config = this.parsedConfig[configIndex];
        // Name should be overwritten in case the casing changed
        const modifiedConfig = Object.assign({}, config, {
          name,
          value,
          modified: true,
        });
        if (append) {
          this.parsedConfig.splice(configIndex + 1, 0, modifiedConfig);
        } else {
          this.parsedConfig[configIndex] = modifiedConfig;
        }
      } else {`,
    patched: `      // Waffle: an appended value goes where a new variable goes, as native --add writes it.
      if (configIndex !== -1 && !append) {
        const config = this.parsedConfig[configIndex];
        // Name should be overwritten in case the casing changed
        this.parsedConfig[configIndex] = Object.assign({}, config, {
          name,
          value,
          modified: true,
        });
      } else {`,
  },
  {
    // A header that \`set\` added took \`isSection\` from the variable's path, which is false, so
    // the next change in the same batch did not find that section and added another header.
    pristine: `            const newSection = {
              isSection,`,
    patched: `            // Waffle: the header of a section this change adds.
            const newSection = {
              isSection: true,`,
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
    // A continued value's lines are joined with the backslash and newline kept, which the value
    // parser drops after writing the spaces before them, as native parse_value does.
    pristine: `    if (c === '\\\\' && ESCAPED_CHARS.has(rawValue[i + 1])) {`,
    patched: `    // Waffle: a continuation onto the next line.
    if (c === '\\\\' && rawValue[i + 1] === '\\n') {
      i++;
    } else if (c === '\\\\' && ESCAPED_CHARS.has(rawValue[i + 1])) {`,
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
          // Waffle: stats that prove a change, as native ie_match_stat decides before reading.
          entry._statChanged = !!stage && !racy && compareStats(stats, stage, filemode, trustino);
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
        const refreshed = index.entriesMap.get(filepath);
        // Waffle: the walk hashed this file clean, so smudgeRacy keeps its stats.
        refreshed._verified = true;
        // Waffle: like native refresh_cache_ent, a refresh records stats and never changes the
        // mode; with core.fileMode false the work tree's executable bit would otherwise land.
        refreshed.mode = stage.mode;`,
  },
  {
    pristine: `                  index.insert({ filepath: entry._fullpath, stats, oid });`,
    patched: `                  index.insert({ filepath: entry._fullpath, stats, oid });
                  const refreshed = index.entriesMap.get(entry._fullpath);
                  // Waffle: hashed clean just now; see smudgeRacy. A refresh keeps the mode.
                  refreshed._verified = true;
                  refreshed.mode = stage.mode;`,
  },
];
/**
 * Native `add_index_entry` (read-cache.c) refuses an index where one path is both a file and a
 * directory. With `ADD_CACHE_OK_TO_REPLACE`, which `add`, `reset -- <path>` and `unpack_trees`
 * (checkout, merge, stash apply) pass, `check_file_directory_conflict` removes the same-stage
 * entries the new one conflicts with instead. Upstream inserted beside them, so `add d/x`, after
 * the tracked file `d` became a directory, kept both. `insert` takes the flag as `replace`, and
 * only the callers whose native counterpart passes it set it (`add` stages through `stagePaths`
 * in `src/git-index.ts`, which sets it too); upstream's `updateIndex`, like
 * native `update-index --add` without `--replace`, refuses. Upstream's library `stash` apply
 * refuses too, before it changes the work tree (see `stashApplyHunks`): native records such a
 * path as a conflict, which upstream's apply cannot.
 */
const replacingCallers: SourceHunk[] = (
  [
    // `merge --abort`: native reset --merge, through unpack_trees.
    [
      `            index.insert({
              filepath: entry.path,
              oid: entry.oid,
              stage: 0,
            });`,
      "stage: 0,",
      "stage: 0,\n              replace: true,",
    ],
    // Checkout: unpack_trees, in the walk and in its update helper.
    [
      `                index.insert({
                  filepath: fullpath,
                  stats,
                  oid,
                });`,
      "oid,",
      "oid,\n                  replace: true,",
    ],
    [
      `    index.insert({
      filepath: fullpath,
      stats,
      oid,
    });`,
      "oid,",
      "oid,\n      replace: true,",
    ],
    // A merge's clean entries: unpack_trees.
    [`index.insert({ filepath, oid: r.mergeResult.oid, stage: 0 });`, "stage: 0 }", "stage: 0, replace: true }"],
    // `reset -- <path>`: native update_index_from_diff.
    [
      `        if (oid) {
          index.insert({ filepath, stats, oid });`,
      "stats, oid });",
      "stats, oid, replace: true });",
    ],
  ] as const
).map(([pristine, from, to, core = true]: readonly [string, string, string, boolean?]) => ({
  pristine,
  patched: pristine.replace(from, to),
  core,
}));

/**
 * Upstream's library `stash` apply walks each pair of stash commits and, pass by pass, writes the
 * work tree and then stages, each pass under its own lock. Native `stash apply` takes
 * `index.lock` before it reads any tree, holds it to its one index write, and refuses an index
 * update it cannot make before it changes any file. The apply now does the same: it takes the
 * lock exclusively first, so a lock another Git command holds is reported before anything else.
 * It then works out every pass from the stash trees and applies every queued index change,
 * deletions and conflicts between the changes included, to the index in memory, and checks every
 * pass's work-tree obstructions. Only when all of them hold does it write the work tree, pass by
 * pass, and then the index once. A refusal leaves the work tree and index as they were, and no
 * other command can stage between the passes. Native Git 2.56 records a stashed file `d` over a
 * staged `d/x` as a conflict at stage 3 and exits 1, which upstream's apply cannot. The CLI's own
 * `stash apply` does not use this path. Cherry-pick's one pass takes the same lock before it
 * moves the branch. The managers entry bundles the helpers too.
 */
const stashApplyHunks: SourceHunk[] = [
  {
    pristine: `async function applyTreeChanges({
  fs,
  dir,
  gitdir,
  stashCommit,
  parentCommit,
  wasStaged,
}) {
  const dirRemoved = [];
  const stageUpdated = [];`,
    patched: `// Waffle: take index.lock exclusively before any tree is read, and hold it through the index
// write, as native stash apply does. The caller's cache, when given, carries the held lock to
// every index write under it.
async function withApplyLock(fs, gitdir, body, cache = {}) {
  const promises = fs._original_unwrapped_fs.promises ?? fs._original_unwrapped_fs;
  const indexLock = join(gitdir, 'index.lock');
  try {
    await promises.writeFile(indexLock, new Uint8Array(), { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    throw new Error(\`Unable to create '\${indexLock}': File exists. Another git process seems to be running in this repository; if not, remove the file and try again.\`)
  }
  const held = { held: true };
  cache.indexLock = held;
  try {
    return await body(cache)
  } finally {
    held.held = false;
    await promises.unlink(indexLock).catch(() => {});
  }
}

// Waffle: every pass's index changes go into the index in memory and every pass's work-tree
// obstructions are checked first, so a refusal throws before any file is written and nothing
// is published; then each pass writes the work tree, and the index is written once.
async function applyPasses({ fs, dir, gitdir, cache, passes }) {
  await GitIndexManager.acquire({ fs, gitdir, cache }, async index => {
    for (const { stageUpdated } of passes) {
      stageUpdated.forEach(({ filepath, stats, oid }) => {
        index.insert({ filepath, stats, oid });
      });
    }
    await checkWorkdirOps({ fs, dir, passes });
    for (const { ops, dirRemoved } of passes) {
      await writeWorkdirOps({ fs, dir, gitdir, ops, dirRemoved });
    }
  });
}

// Waffle: what each op leaves at its path.
const OP_RESULTS = { mkdir: 'dir', write: 'file', rm: 'absent', rmdir: 'absent' };

// Waffle: the work-tree obstructions native's unpack_trees finds before it writes anything
// (verify_uptodate, verify_absent), for every pass at once: a file written or removed where a
// directory is, a directory made where a file is, and a path below anything but a directory.
// Each op is checked against the work tree as the ops before it, in every pass, leave it.
async function checkWorkdirOps({ fs, dir, passes }) {
  const planned = new Map();
  const kind = async filepath => {
    if (planned.has(filepath)) return planned.get(filepath)
    const stats = await fs.lstat(join(dir, filepath));
    if (!stats) return 'absent'
    if (stats.isDirectory()) return 'dir'
    return stats.isSymbolicLink() ? 'link' : 'file'
  };
  for (const { ops } of passes) {
    for (const { method, filepath } of ops) {
      await checkWorkdirOp(method, filepath, kind);
      planned.set(filepath, OP_RESULTS[method]);
    }
  }
}

async function checkWorkdirOp(method, filepath, kind) {
  const parts = filepath.split('/');
  for (let end = 1; end < parts.length; end++) {
    const found = await kind(parts.slice(0, end).join('/'));
    if (found !== 'dir' && found !== 'absent') throw workdirObstruction(filepath)
  }
  const found = await kind(filepath);
  const wantsFile = method === 'write' || method === 'rm';
  if (wantsFile && found === 'dir') throw workdirObstruction(filepath)
  if (!wantsFile && (found === 'file' || found === 'link')) throw workdirObstruction(filepath)
}

function workdirObstruction(filepath) {
  const message = 'Your local changes to the following files would be overwritten by merge:';
  return new Error(\`\${message}\\n\\t\${filepath}\`)
}

// Waffle: what one pass changes, worked out from the two trees before anything is written.
async function analyzeTreeChanges({
  fs,
  dir,
  gitdir,
  stashCommit,
  parentCommit,
  wasStaged,
}) {
  const dirRemoved = [];
  const stageUpdated = [];`,
  },
  {
    pristine: `  // apply the changes to work dir
  await acquireLock(gitdir, async () => {
    for (const op of ops) {`,
    patched: `  return { ops, dirRemoved, stageUpdated }
}

// Waffle: upstream's work-tree writes for one pass, unchanged.
async function writeWorkdirOps({ fs, dir, gitdir, ops, dirRemoved }) {
  // apply the changes to work dir
  await acquireLock(gitdir, async () => {
    for (const op of ops) {`,
  },
  {
    pristine: `  });

  // update the stage
  await GitIndexManager.acquire({ fs, gitdir, cache: {} }, async index => {
    stageUpdated.forEach(({ filepath, stats, oid }) => {
      index.insert({ filepath, stats, oid });
    });
  });
}`,
    patched: `  });
}`,
  },
  {
    pristine: `  // compare the stash commit tree with its parent commit
  for (let i = 0; i < stashParents.length - 1; i++) {
    const applyingCommit = await _readCommit({
      fs,
      cache: {},
      gitdir,
      oid: stashParents[i + 1],
    });
    const wasStaged = applyingCommit.commit.message.startsWith('stash-Index');

    await applyTreeChanges({
      fs,
      dir,
      gitdir,
      stashCommit: stashParents[i + 1],
      parentCommit: stashParents[i],
      wasStaged,
    });
  }
}`,
    patched: `  // Waffle: one lock over every pass, taken before any tree is read; see stashApplyHunks.
  await withApplyLock(fs, gitdir, async cache => {
    const passes = [];
    // compare the stash commit tree with its parent commit
    for (let i = 0; i < stashParents.length - 1; i++) {
      const applyingCommit = await _readCommit({
        fs,
        cache: {},
        gitdir,
        oid: stashParents[i + 1],
      });
      const wasStaged = applyingCommit.commit.message.startsWith('stash-Index');

      passes.push(
        await analyzeTreeChanges({
          fs,
          dir,
          gitdir,
          stashCommit: stashParents[i + 1],
          parentCommit: stashParents[i],
          wasStaged,
        })
      );
    }
    await applyPasses({ fs, dir, gitdir, cache, passes });
  });
}`,
    // Only the core entry has the stash command.
    core: true,
  },
  {
    // Every path the walk visits is in the stash's trees, so it is tracked there, and native
    // applies it whatever the ignore rules say. Upstream skipped a path the work tree's ignore
    // rules matched; with every pass worked out first, a pass that changes \`.gitignore\` no
    // longer changes what the next one applies.
    pristine: `      if (
        filepath === '.' ||
        (await GitIgnoreManager.isIgnored({ fs, dir, gitdir, filepath }))
      ) {
        return
      }
      const type = stash ? await stash.type() : await parent.type();`,
    patched: `      // Waffle: tracked in the stash, so applied whatever the ignore rules say.
      if (filepath === '.') {
        return
      }
      const type = stash ? await stash.type() : await parent.type();`,
  },
  {
    // Cherry-pick moved the branch and only then took the index lock to apply the new commit,
    // so a lock another command held left HEAD ahead of the index and work tree. Native takes
    // the lock before it merges. The pick now holds it from the local-changes check to its
    // index write whenever it will move the branch.
    pristine: `  // The working tree is rewritten after a successful cherry-pick, and also when
  // conflicts are written out. Like \`git cherry-pick\`, refuse to start if that
  // would overwrite local changes to the files the picked commit touches.
  // Writing out conflicts rewrites every tracked file, so in that mode any local
  // change to a tracked file is in the way.
  if (dir && ((!dryRun && !noUpdateBranch) || !abortOnConflict)) {
    const filepaths = await findLocalChanges({
      fs,
      cache,
      dir,
      gitdir,
      headTree: currentCommit.tree,
      baseTree: cherryParent.tree,
      theirTree: cherryCommit.tree,
      allTracked: !abortOnConflict,
    });
    if (filepaths.length > 0) {
      throw new CherryPickLocalChangesError(filepaths)
    }
  }

  // Three-way merge
  // - ourOid: current HEAD tree
  // - baseOid: parent of commit being cherry-picked
  // - theirOid: the commit being cherry-picked
  const mergedTreeOid = await GitIndexManager.acquire(
    { fs, gitdir, cache, allowUnmerged: false },
    async index => {
      return mergeTree({
        fs,
        cache,
        dir,
        gitdir,
        index,
        ourOid: currentCommit.tree,
        baseOid: cherryParent.tree,
        theirOid: cherryCommit.tree,
        ourName: 'HEAD',
        baseName: \`parent of \${cherryOid.slice(0, 7)}\`,
        theirName: cherryOid.slice(0, 7),
        dryRun,
        abortOnConflict,
        mergeDriver,
      })
    }
  );

  if (mergedTreeOid instanceof MergeConflictError) {
    throw mergedTreeOid
  }

  // Create new commit with single parent
  const newOid = await _commit({
    fs,
    cache,
    gitdir,
    message: cherryCommit.message,
    tree: mergedTreeOid,
    parent: [currentOid], // Single parent: current HEAD
    author: cherryCommit.author, // Preserve original author
    committer, // New committer
    dryRun,
    noUpdateBranch,
  });

  // If we actually updated the branch (not a dryRun and branch pointer updated),
  // make the working tree and index match the newly created commit so there are
  // no staged/unstaged changes left after a successful cherry-pick.
  // Skip it when \`noUpdateBranch\` is true.
  if (dir && !dryRun && !noUpdateBranch) {
    await applyTreeChanges({
      fs,
      dir,
      gitdir,
      stashCommit: newOid,
      parentCommit: currentOid,
      wasStaged: true,
    });
  }

  return newOid
}`,
    patched: `  // Waffle: hold index.lock from the local-changes check to the index write whenever the
  // branch will move, as native cherry-pick holds it before it merges.
  const publish = dir && !dryRun && !noUpdateBranch;
  const pick = async () => {
    // The working tree is rewritten after a successful cherry-pick, and also when
    // conflicts are written out. Like \`git cherry-pick\`, refuse to start if that
    // would overwrite local changes to the files the picked commit touches.
    // Writing out conflicts rewrites every tracked file, so in that mode any local
    // change to a tracked file is in the way.
    if (dir && ((!dryRun && !noUpdateBranch) || !abortOnConflict)) {
      const filepaths = await findLocalChanges({
        fs,
        cache,
        dir,
        gitdir,
        headTree: currentCommit.tree,
        baseTree: cherryParent.tree,
        theirTree: cherryCommit.tree,
        allTracked: !abortOnConflict,
      });
      if (filepaths.length > 0) {
        throw new CherryPickLocalChangesError(filepaths)
      }
    }

    // Three-way merge
    // - ourOid: current HEAD tree
    // - baseOid: parent of commit being cherry-picked
    // - theirOid: the commit being cherry-picked
    const mergedTreeOid = await GitIndexManager.acquire(
      { fs, gitdir, cache, allowUnmerged: false },
      async index => {
        return mergeTree({
          fs,
          cache,
          dir,
          gitdir,
          index,
          ourOid: currentCommit.tree,
          baseOid: cherryParent.tree,
          theirOid: cherryCommit.tree,
          ourName: 'HEAD',
          baseName: \`parent of \${cherryOid.slice(0, 7)}\`,
          theirName: cherryOid.slice(0, 7),
          dryRun,
          abortOnConflict,
          mergeDriver,
        })
      }
    );

    if (mergedTreeOid instanceof MergeConflictError) {
      throw mergedTreeOid
    }

    // Create new commit with single parent
    const newOid = await _commit({
      fs,
      cache,
      gitdir,
      message: cherryCommit.message,
      tree: mergedTreeOid,
      parent: [currentOid], // Single parent: current HEAD
      author: cherryCommit.author, // Preserve original author
      committer, // New committer
      dryRun,
      noUpdateBranch,
    });

    // Waffle: the new commit's changes, applied under the lock this pick holds.
    if (publish) {
      const pass = await analyzeTreeChanges({
        fs,
        dir,
        gitdir,
        stashCommit: newOid,
        parentCommit: currentOid,
        wasStaged: true,
      });
      await applyPasses({ fs, dir, gitdir, cache, passes: [pass] });
    }
    return newOid
  };
  return publish ? withApplyLock(fs, gitdir, pick, cache) : pick()
}`,
    core: true,
  },
];

/**
 * Native history walks treat a commit listed in `.git/shallow` as having no parents
 * (`register_shallow` grafts it, `shallow.c`), and skip a pack whose index cannot be read
 * (`open_pack_index` in `packfile.c`). Upstream's `isDescendent` compared a shallow commit's
 * recorded parents before it stopped there, so a branch past the boundary looked merged, and
 * its prefix lookup failed on the first unreadable index.
 */
const historyHunks: SourceHunk[] = [
  {
    pristine: `    const commit = GitCommit.from(object).parse();
    // Are any of the parents the sought-after ancestor?
    for (const parent of commit.parent) {`,
    patched: `    const commit = GitCommit.from(object).parse();
    // Waffle: a shallow commit has no parents, as native's graft says.
    if (shallows.has(oid)) continue
    // Are any of the parents the sought-after ancestor?
    for (const parent of commit.parent) {`,
    core: true,
  },
  {
    pristine: `  const idx = await fs.read(filename);
  return GitPackIndex.fromIdx({ idx, getExternalRefDelta })
}`,
    patched: `  // Waffle: native add_packed_git takes an index only beside a regular .pack file, so
  // without one there is no pack (null), and open_pack_index skips a pack whose index it
  // cannot open, whatever the error (undefined).
  if (!(await isPackFile(fs, filename.replace(/\\.idx$/, '.pack')))) return null
  const idx = await fs.read(filename).catch(() => null);
  // Waffle: native load_idx. A pack whose index fails native's checks is skipped, as native
  // skips it; a valid version 1 index, which upstream cannot parse, is refused rather than
  // skipped, so no lookup misses the objects it lists.
  const version = idx ? packIndexVersion(idx) : 0;
  if (version === 0) return undefined
  if (version === 1) {
    const message = \`Waffle cannot read version 1 pack index \${filename}\`;
    throw Object.assign(new Error(message), { code: 'UnsupportedPackIndex' })
  }
  return GitPackIndex.fromIdx({ idx, getExternalRefDelta })
}

// Waffle: whether a path is a regular file once links are followed, as native's stat checks.
async function isPackFile(fs, path) {
  try {
    return (await fs._stat(path)).isFile()
  } catch {
    return false
  }
}

// Waffle: native load_idx's checks on a pack index for SHA-1: 1 or 2 for an index it reads, 0
// for one it refuses (too small, an unknown version, a decreasing fan-out table, a wrong size).
function packIndexVersion(idx) {
  const view = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
  if (idx.byteLength < 4 * 256 + 40) return 0
  const versioned = view.getUint32(0) === 0xff744f63;
  if (versioned && view.getUint32(4) !== 2) return 0
  const fanout = versioned ? 8 : 0;
  let count = 0;
  for (let byte = 0; byte < 256; byte++) {
    const next = view.getUint32(fanout + 4 * byte);
    if (next < count) return 0
    count = next;
  }
  if (!versioned) return idx.byteLength === 4 * 256 + 40 + count * 24 ? 1 : 0
  const least = 8 + 4 * 256 + 40 + count * 28;
  const most = least + Math.max(count - 1, 0) * 8;
  return idx.byteLength >= least && idx.byteLength <= most ? 2 : 0
}

// Waffle: the sorted object IDs a pack index lists, read through the command's pack index cache;
// null when there is no regular pack beside it, so native never registers it, and undefined
// when native refuses the index of a pack it registered.
async function packIndexObjects(fs, cache, filename) {
  const p = await readPackIndex({ fs: new FileSystem(fs), cache, filename });
  return p ? p.hashes : p
}`,
  },
  {
    pristine: `    if (p.error) throw new InternalError(p.error)
    // If the packfile DOES have the oid we're looking for...
    if (p.offsets.has(oid)) {
      // Derive the .pack path from the .idx path`,
    patched: `    // Waffle: a pack whose index native refuses is skipped.
    if (!p) continue
    if (p.error) throw new InternalError(p.error)
    // If the packfile DOES have the oid we're looking for...
    if (p.offsets.has(oid)) {
      // Derive the .pack path from the .idx path`,
  },
  {
    pristine: `    if (p.error) throw new InternalError(p.error)
    // If the packfile DOES have the oid we're looking for...
    if (p.offsets.has(oid)) {
      return true`,
    patched: `    // Waffle: a pack whose index native refuses is skipped.
    if (!p) continue
    if (p.error) throw new InternalError(p.error)
    // If the packfile DOES have the oid we're looking for...
    if (p.offsets.has(oid)) {
      return true`,
    core: true,
  },
  {
    pristine: `    if (p.error) throw new InternalError(p.error)
    // Search through the list of oids in the packfile`,
    patched: `    // Waffle: a pack whose index native refuses is skipped.
    if (!p) continue
    if (p.error) throw new InternalError(p.error)
    // Search through the list of oids in the packfile`,
    core: true,
  },
];

/**
 * Native merge-ort records the tree of a conflicted merge's result, conflict markers included,
 * as `AUTO_MERGE`. Upstream builds that tree and drops it; the conflict error now carries it.
 */
const mergeStateHunks: SourceHunk[] = [
  {
    pristine: `    return new MergeConflictError(
      unmergedFiles,
      bothModified,
      deleteByUs,
      deleteByTheirs
    )
  }

  return results.oid`,
    patched: `    const error = new MergeConflictError(
      unmergedFiles,
      bothModified,
      deleteByUs,
      deleteByTheirs
    );
    // Waffle: the result's tree, conflict markers included, for native's AUTO_MERGE.
    error.data.tree = results.oid;
    return error
  }

  return results.oid`,
    core: true,
  },
];

const fileDirectoryHunks: SourceHunk[] = [
  {
    pristine: `  insert({ filepath, stats, oid, stage = 0 }) {`,
    patched: `  insert({ filepath, stats, oid, stage = 0, replace = false }) {`,
  },
  {
    pristine: `    this._addEntry(entry);

    this._dirty = true;
  }
`,
    patched: `    // Waffle: native check_file_directory_conflict; see _fileDirectoryConflicts.
    if (stage === 0) this._replaceConflicts(filepath, replace);
    this._addEntry(entry);
    if (this._directories) this._addDirectories(filepath);

    this._dirty = true;
  }

  // Waffle: native add_index_entry_with_check. Without ADD_CACHE_OK_TO_REPLACE a conflict fails
  // the insert before anything changes; with it, each conflicting stage-0 entry goes.
  _replaceConflicts(filepath, replace) {
    const conflicts = this._fileDirectoryConflicts(filepath);
    if (conflicts.length > 0 && !replace) {
      throw new Error(\`'\${filepath}' appears as both a file and as a directory\`)
    }
    for (const path of conflicts) this._removeStageZero(path);
  }

  // Waffle: native has_dir_name and has_file_name. A stage-0 entry conflicts with the stage-0
  // entry at each of its parent directories, and every stage-0 entry below it. Native compares
  // only the same stage, so another stage of those paths is no conflict.
  _fileDirectoryConflicts(filepath) {
    const conflicts = [];
    for (let end = filepath.indexOf('/'); end !== -1; end = filepath.indexOf('/', end + 1)) {
      const parent = filepath.slice(0, end);
      if (this._entries.get(parent)?.flags.stage === 0) conflicts.push(parent);
    }
    // A stage-0 file here means nothing below it can be at stage 0.
    if (this._entries.get(filepath)?.flags.stage === 0) return conflicts
    if (!this._directories) {
      this._directories = new Set();
      for (const path of this._entries.keys()) this._addDirectories(path);
    }
    if (!this._directories.has(filepath)) return conflicts
    const below = filepath + '/';
    for (const [path, entry] of this._entries) {
      if (path.startsWith(below) && entry.flags.stage === 0) conflicts.push(path);
    }
    return conflicts
  }

  // Waffle: native remove_index_entry_at, which removes one stage. The path's other stages stay,
  // held by the lowest of them as fromBuffer leaves an unmerged path, and it stays unmerged.
  _removeStageZero(path) {
    const stages = this._entries.get(path).stages;
    stages[0] = undefined;
    const lowest = stages.find(Boolean);
    if (!lowest) {
      this._entries.delete(path);
      return
    }
    lowest.stages = stages;
    this._entries.set(path, lowest);
  }

  // Waffle: every directory that has held an entry since _fileDirectoryConflicts first ran.
  // Deletes leave names behind, so a name only means the entries must be scanned, which keeps
  // inserts that conflict with nothing from scanning the whole index.
  _addDirectories(filepath) {
    for (let end = filepath.indexOf('/'); end !== -1; end = filepath.indexOf('/', end + 1)) {
      this._directories.add(filepath.slice(0, end));
    }
  }
`,
  },
];

/**
 * What `stash push` and every checkout need to leave the work tree as native Git does, and the
 * index entries Waffle refuses instead of misreading.
 */
const checkoutParityHunks: SourceHunk[] = [
  {
    // Native checkout_entry unlinks the old file before it writes the new one, so a hard link to
    // it keeps its bytes, and a case-insensitive filesystem stores the name the index spells.
    // Upstream wrote over the file in place unless its mode changed.
    pristine: `                  if (chmod) {
                    // Note: the mode option of fs.write only works when creating files,
                    // not updating them. Since the \`fs\` plugin doesn't expose \`chmod\` this
                    // is our only option.
                    await fs.rm(filepath);
                  }`,
    patched: `                  // Waffle: unlink first, as native checkout_entry does, whatever the mode.
                  await fs.rm(filepath);`,
    core: true,
  },
  {
    pristine: `    if (chmod) {
      await fs.rm(filepath);
    }`,
    patched: `    // Waffle: unlink first, as native checkout_entry does, whatever the mode.
    await fs.rm(filepath);`,
    core: true,
  },
  {
    // Upstream decoded the target as UTF-8 and called symlink over whatever was there, so a
    // retargeted link failed with EEXIST and a raw target was written changed.
    pristine: `  async writelink(filename, buffer) {
    return this._symlink(buffer.toString('utf8'), filename)
  }`,
    patched: `  async writelink(filename, buffer) {
    // Waffle: replace what is there, as native checkout unlinks before it writes, and keep the
    // target's bytes: a POSIX target need not be UTF-8. With core.symlinks false the link is
    // written as a regular file holding its target, as native's checkout writes it.
    await this.rm(filename);
    if (this._original_unwrapped_fs?.waffleCommand?.symlinks === false) return this.write(filename, buffer)
    return this._symlink(buffer, filename)
  }`,
    only: ["index.js", "index.cjs", "models/index.js"],
  },
  {
    // With core.symlinks false, \`writelink\` writes a link as a regular file, whose stats would
    // stage it as one. Native stages the tree's link mode, as ce_mode_from_stat keeps it.
    pristine: `                // Submodules are present in the git index but use a unique mode different from trees
                if (method === 'mkdir-index') {`,
    patched: `                // Waffle: a link stays a link in the index, also when written as a file.
                if (mode === 0o120000) {
                  stats.mode = 0o120000;
                }
                // Submodules are present in the git index but use a unique mode different from trees
                if (method === 'mkdir-index') {`,
    core: true,
  },
  {
    pristine: `  const stats = await fs.lstat(filepath);
  if (mode === 0o100755) {
    stats.mode = 0o755;
  }`,
    patched: `  const stats = await fs.lstat(filepath);
  if (mode === 0o100755) {
    stats.mode = 0o755;
  }
  // Waffle: a link stays a link in the index, also when written as a file.
  if (mode === 0o120000) {
    stats.mode = 0o120000;
  }`,
    core: true,
  },
  {
    // Upstream converted CRLF only for core.autocrlf 'true', decoding the bytes as UTF-8 (which
    // stripped a BOM) and ignoring .gitattributes. Native decides per path from its attributes
    // and core.autocrlf, and never converts content it calls binary (convert.c crlf_to_git).
    pristine: `    if (options.autocrlf === 'true') {
      try {
        buffer = new TextDecoder('utf8', { fatal: true }).decode(buffer);
        buffer = buffer.replace(/\\r\\n/g, '\\n');
        buffer = new TextEncoder().encode(buffer);
      } catch (error) {
        // non utf8 file
      }
    }`,
    patched: `    // Waffle: the command's filesystem converts as native convert_to_git does; see
    // packages/git/src/git-convert.ts. Without it, content is read as it is. A read whose blob
    // is stored passes waffleWrite, as native passes INDEX_WRITE_OBJECT, for core.safecrlf:
    // true, or 'checked' when the command already printed the path's warnings in native order.
    const waffleCommand = this._original_unwrapped_fs.waffleCommand;
    if (waffleCommand && typeof options === 'object' && 'autocrlf' in options && typeof buffer !== 'string')
      buffer = await waffleCommand.toGit(filepath, buffer, options.waffleWrite ?? false);`,
    only: ["index.js", "index.cjs", "models/index.js"],
  },
  {
    // Upstream's config schema reads core.filemode with a stricter boolean than native's, so a
    // value such as 0 failed every walk. The command parsed it as native does when it started.
    pristine: `          const filemode = await config.get('core.filemode');`,
    patched: `          // Waffle: the command's core.fileMode, parsed as native git_config_bool does.
          const waffleCommand = fs._original_unwrapped_fs?.waffleCommand;
          const filemode = waffleCommand ? waffleCommand.fileMode : await config.get('core.filemode');`,
  },
  {
    // Native checks the version before the checksum, and skips the checksum when it is all
    // zeros, as index.skipHash and feature.manyFiles write it (read-cache.c verify_hdr).
    pristine: `    // Verify shasum after we ensured that the file has a magic number
    const shaComputed = await shasum(buffer.slice(0, -20));
    const shaClaimed = buffer.slice(-20).toString('hex');
    if (shaClaimed !== shaComputed) {
      throw new InternalError(
        \`Invalid checksum in GitIndex buffer: expected \${shaClaimed} but saw \${shaComputed}\`
      )
    }

    const version = reader.readUInt32BE();
    if (version !== 2) {
      throw new InternalError(\`Unsupported dircache version: \${version}\`)
    }`,
    patched: `    const version = reader.readUInt32BE();
    if (version !== 2) {
      // Waffle: name the index this parser cannot read instead of reporting an internal error.
      // Native writes version 3 for intent-to-add and skip-worktree entries, which sparse
      // checkouts use, and version 4 when index.version or feature.manyFiles asks for it.
      throw new Error(
        \`index version \${version} is not supported: Waffle's Git reads version 2, without \` +
          'intent-to-add, skip-worktree or sparse entries'
      )
    }

    // Verify shasum after we ensured that the file has a magic number
    // Waffle: an all-zero checksum is not verified, as in native verify_hdr.
    const shaComputed = await shasum(buffer.slice(0, -20));
    const shaClaimed = buffer.slice(-20).toString('hex');
    if (shaClaimed !== '0'.repeat(40) && shaClaimed !== shaComputed) {
      throw new InternalError(
        \`Invalid checksum in GitIndex buffer: expected \${shaClaimed} but saw \${shaComputed}\`
      )
    }`,
  },
  {
    // Upstream stopped after the entries. Native refuses an extension whose signature does not
    // start with A-Z, which a reader must understand: a split index ('link') keeps most entries
    // in a shared file, and a sparse index ('sdir') keeps directories as entries, so dropping
    // either on the next write would lose entries (read-cache.c read_index_extension).
    pristine: `      i++;
    }
    return index
  }`,
    patched: `      i++;
    }
    // Waffle: refuse an extension a reader must understand.
    while (reader.tell() + 8 <= buffer.length - 20) {
      const signature = reader.toString('latin1', 4);
      const size = reader.readUInt32BE();
      if (signature[0] < 'A' || signature[0] > 'Z')
        throw new Error(
          \`index uses the \${signature} extension, which Waffle's Git does not support\` +
            (signature === 'link' ? '; turn it off with git update-index --no-split-index' : '')
        )
      reader.seek(reader.tell() + size);
    }
    return index
  }`,
  },
  {
    // Native leaves an assume-unchanged entry's file alone: status and stash ignore its edits.
    // Upstream compared it like any other, so a stash saved the edit a native one ignores.
    pristine: `      entry.flags = parseCacheEntryFlags(flags);`,
    patched: `      entry.flags = parseCacheEntryFlags(flags);
      // Waffle: refuse an assume-unchanged entry rather than compare it as native would not.
      if (entry.flags.assumeValid)
        throw new Error(
          'assume-unchanged index entries are not supported; clear them with ' +
            'git update-index --no-assume-unchanged'
        )`,
  },
  {
    // A forced checkout rewrote a file only when its content differed, so `stash push` left a
    // stashed mode change (chmod +x) in the work tree.
    pristine: `                  } else {
                    return ['conflict', fullpath]
                  }
                }
              } else if (force) {`,
    patched: `                  } else {
                    return ['conflict', fullpath]
                  }
                }
                // Waffle: a forced checkout restores the mode too, as native reset --hard does,
                // a change of file type included. With core.fileMode false, native ignores only
                // the executable bit, the one difference between 100644 and 100755.
                const workdirMode = await workdir.mode();
                const commitMode = await commit.mode();
                const executableOnly = (workdirMode ^ commitMode) === 0o111;
                const fileMode = fs._original_unwrapped_fs.waffleCommand?.fileMode !== false;
                if (force && workdirMode !== commitMode && (fileMode || !executableOnly))
                  return ['update', fullpath, await commit.oid(), commitMode, true]
              } else if (force) {`,
    core: true,
  },
  {
    // Native ie_match_stat (read-cache.c) calls a file changed when its size is not the nonzero
    // size the index recorded, without reading it. Upstream hashed the converted content, so a
    // CRLF edit to a file its attributes make LF read as clean: status listed nothing, stash
    // skipped it, a refresh recorded the new size, and checkout overwrote it.
    pristine: `              // Update the stats in the index so we will get a "cache hit" next time
              // 1) if we can (because the oid and mode are the same)
              // 2) and only if we need to (because other stats differ)
              // 3) and only if the caller opted in to refreshing the index
              if (
                self.refresh &&
                stage &&
                oid === stage.oid &&`,
    patched: `              // Waffle: a size other than the recorded nonzero one is a change, whatever the
              // converted content hashes to, as native ie_match_stat decides.
              entry._sizeChanged = !!stage && stage.size !== 0 && stats.size !== stage.size;
              // Update the stats in the index so we will get a "cache hit" next time
              // 1) if we can (because the oid and mode are the same)
              // 2) and only if we need to (because other stats differ)
              // 3) and only if the caller opted in to refreshing the index
              if (
                self.refresh &&
                stage &&
                oid === stage.oid &&
                !entry._sizeChanged &&`,
  },
  {
    pristine: `          workdirOid = await workdir.oid();
        }`,
    patched: `          workdirOid = await workdir.oid();
          // Waffle: a changed size lists the file as modified, as in native status.
          if (workdir._sizeChanged && sizeChanges) workdirOid = 'waffle-size-changed';
          // Waffle: \`statChanges\` lists a file whose stats changed as modified, as native
          // \`add\` re-reads it, whatever its content hashes to.
          if (workdir._statChanged && statChanges) workdirOid = 'waffle-stat-changed';
          // Waffle: \`modeChanges\` lists a file whose mode differs from its index entry as
          // modified, as native ie_match_stat does, from the stats the walk already read: a change
          // of file type always, the executable bit only with core.fileMode. With core.symlinks
          // false a regular file where the index has a link is that link (ce_mode_from_stat).
          if (modeChanges && stageType === 'blob') {
            const workdirMode = await workdir.mode();
            const stageMode = await stage.mode();
            const executableOnly = (workdirMode ^ stageMode) === 0o111;
            const hooks = fs._original_unwrapped_fs?.waffleCommand;
            const fileMode = hooks?.fileMode !== false;
            const linkAsFile =
              hooks?.symlinks === false && stageMode === 0o120000 && (workdirMode & 0o170000) === 0o100000;
            if (workdirMode !== stageMode && !linkAsFile && (fileMode || !executableOnly))
              workdirOid = 'waffle-mode-changed';
          }
        }`,
    core: true,
  },
  {
    // `sizeChanges: false` compares converted content alone. Checkout's whole-tree guard uses it,
    // so a file native would carry across the switch is not refused; the per-path checkout checks
    // still treat a changed size as a local change.
    pristine: `  ignored: shouldIgnore = false,
  refresh = true,
}) {`,
    patched: `  ignored: shouldIgnore = false,
  refresh = true,
  sizeChanges = true,
  statChanges = false,
  modeChanges = false,
  // Waffle: list a repository inside the work tree as one untracked entry, \`sub/\`, as
  // native lists untracked entries; see GitWalkerFs#readdir.
  nested = false,
  // Waffle: told each file a lookup by name could not lstat, in place of the command's hook;
  // see GitWalkerFs#_dropUnreadable.
  unreadable,
}) {`,
    core: true,
  },
  {
    pristine: `                if (
                  (await workdir.oid()) !== (await stage.oid()) &&
                  (await workdir.oid()) !== (await commit.oid())
                ) {`,
    patched: `                // Waffle: a changed size is a local change, as native verify_uptodate finds it.
                const workdirOid = await workdir.oid();
                if (
                  workdir._sizeChanged ||
                  (workdirOid !== (await stage.oid()) && workdirOid !== (await commit.oid()))
                ) {`,
    core: true,
  },
  {
    pristine: `              if ((await stage.oid()) !== (await workdir.oid())) {`,
    patched: `              // Waffle: a changed size is a local change, as native verify_uptodate finds it.
              if ((await stage.oid()) !== (await workdir.oid()) || workdir._sizeChanged) {`,
    core: true,
  },
  {
    // Native ce_permissions (read-cache.c) makes a regular file executable when its owner may
    // execute it. Upstream counted any execute bit, so a 0654 file read as 100755: status listed
    // it as changed, and a forced checkout rewrote it and dropped its group execute bit.
    pristine: `  if (permissions & 0b001001001) {`,
    patched: `  // Waffle: only the owner's execute bit, as native ce_permissions decides.
  if (permissions & 0o100) {`,
  },
];

/**
 * Native `write_loose_object` (`odb/source-loose.c`, Git v2.56.0) writes a temporary file beside
 * the object and renames it into place with `finalize_object_file` (`object-file.c`). Upstream
 * wrote the object's own path, so a write cut short, by ENOSPC or a crash, left a truncated
 * object that every later write took as present. Like native `create_tmpfile`
 * (`git_mkstemps_mode`, `wrapper.c`), the temporary name is created empty and exclusively, and
 * another is tried when it is taken, up to 16384 names, so a file another process made is never
 * written or removed. Only then is the object written into it. A failed write or rename removes
 * the file and reports its own error, as native `unlink_or_warn` keeps it; Waffle drops the
 * removal's error where native prints a warning. The file is in the command's `heldFiles` from
 * its create until the rename returns, so the CLI removes it on a signal. Native leaves a
 * temporary object behind on a signal for `git gc` to collect; Waffle has no `git prune`.
 * `writeBlob` passes its cache down for that set.
 */
const looseObjectHunks: SourceHunk[] = [
  {
    pristine: "async function writeObjectLoose({ fs, gitdir, object, format, oid }) {",
    patched: "async function writeObjectLoose({ fs, gitdir, object, format, oid, cache }) {",
  },
  {
    pristine: `  if (!(await fs.exists(filepath))) await fs.write(filepath, object);
}`,
    patched: `  if (await fs.exists(filepath)) return
  // Waffle: write an exclusive temporary file and rename it into place, as native
  // finalize_object_file does, so the object's path never holds a partial write.
  const promises = fs._original_unwrapped_fs.promises ?? fs._original_unwrapped_fs;
  const temporary = await createTemporaryObject(fs, dirname(filepath), cache);
  try {
    await promises.writeFile(temporary, object);
    await promises.rename(temporary, filepath);
  } catch (error) {
    // The write's own error is the one to report, whatever the removal meets.
    await promises.unlink(temporary).catch(() => {});
    throw error
  } finally {
    cache?.heldFiles?.delete(temporary);
  }
}

// Waffle: native git_mkstemps_mode creates a new name exclusively, trying up to TMP_MAX (16384)
// names, so it never writes or removes a file it did not create.
async function createTemporaryObject(fs, directory, cache) {
  for (let attempt = 0; attempt < 16384; attempt++) {
    const temporary = \`\${directory}/tmp_obj_\${Math.random().toString(36).slice(2)}\`;
    if (!(await createExclusive(fs, directory, temporary))) continue
    cache?.heldFiles?.add(temporary);
    return temporary
  }
  throw new Error('unable to create temporary file: File exists')
}

// Waffle: create an empty file only if the name is free, and the object's fan-out directory
// only when the create finds it missing. False when another file has the name.
async function createExclusive(fs, directory, temporary) {
  const promises = fs._original_unwrapped_fs.promises ?? fs._original_unwrapped_fs;
  const create = () => promises.writeFile(temporary, new Uint8Array(), { flag: 'wx' }).then(
    () => true,
    error => {
      if (error?.code === 'EEXIST') return false
      throw error
    },
  );
  try {
    return await create()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await fs.mkdir(directory);
  return create()
}`,
  },
  {
    pristine: `  oid = undefined,
  dryRun = false,
}) {`,
    patched: `  oid = undefined,
  dryRun = false,
  cache,
}) {`,
  },
  {
    pristine: "    await writeObjectLoose({ fs, gitdir, object, format: 'deflated', oid });",
    patched: "    await writeObjectLoose({ fs, gitdir, object, format: 'deflated', oid, cache });",
  },
  {
    pristine: `async function writeBlob({ fs, dir, gitdir = join(dir, '.git'), blob }) {`,
    patched: `async function writeBlob({ fs, dir, gitdir = join(dir, '.git'), blob, cache }) {`,
    core: true,
  },
  {
    pristine: `      type: 'blob',
      object: blob,
      format: 'content',
    })`,
    patched: `      type: 'blob',
      object: blob,
      format: 'content',
      cache,
    })`,
    core: true,
  },
];

/**
 * A read commit keeps its object's bytes, so `log --format` prints a subject from the bytes the
 * walk already read, as native does from its commit buffer, instead of reading the commit again.
 * `resolveCommit` and `_readCommit` ship in the managers entry too, so both entries get them.
 */
const commitBytesHunks: SourceHunk[] = [
  {
    pristine: `  return { commit: GitCommit.from(object), oid }
}`,
    patched: `  // Waffle: the object's own bytes, which the parsed commit decodes as UTF-8.
  return { commit: GitCommit.from(object), oid, object }
}`,
  },
  {
    pristine: `  const { commit, oid: commitOid } = await resolveCommit({
    fs,
    cache,
    gitdir,
    oid,
  });
  const result = {
    oid: commitOid,`,
    patched: `  const { commit, oid: commitOid, object } = await resolveCommit({
    fs,
    cache,
    gitdir,
    oid,
  });
  const result = {
    oid: commitOid,
    // Waffle: the commit object's bytes.
    bytes: object,`,
  },
];
const hunks = rawPathHunks.concat(
  racyHunks,
  mergeStateHunks,
  checkoutParityHunks,
  fileDirectoryHunks,
  replacingCallers,
  stashApplyHunks,
  historyHunks,
  looseObjectHunks,
  commitBytesHunks,
);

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

/** Unpatched upstream files the copy needs, with their SHA-256 digests: the manifest (module type,
 * `sideEffects`, dependencies) and the CommonJS models entry that the `require` condition names. */
const unchanged = [
  ["package.json", "a73d5ae691fc61f15c26cb2f16113c5810eb4f6c8446b1cb73994f91c35df326"],
  ["models/index.cjs", "93373aa065d21950742ac5a6eee28d159cea6407d0a1005a2f188532ffa890f4"],
];

/**
 * The patched copies, one directory per content digest. The install is only read: Bun's global
 * store shares one copy of each package between every checkout on the machine, so a write into
 * `node_modules` would change Git for every other project. Each copy sits at
 * `<digest>/node_modules/isomorphic-git`, so bundlers still file its license comments under the
 * package's name. A build never deletes a copy, so a reader keeps whichever one it resolved.
 */
export const patchedCopies = ".build/patched";
/** The link to the current copy that `#isomorphic-git` in `package.json` names. Node refuses an
 * `imports` target with a `node_modules` segment. */
export const patchedPackage = ".build/isomorphic-git";
/** The build lock: an exclusive SQLite transaction on this file serializes publishing a copy and
 * swapping the link. SQLite takes an OS file lock, which the OS drops when its holder exits. */
export const buildLock = ".build/isomorphic-git.lock";
const copyPath = "node_modules/isomorphic-git";
/** Written last into a copy, so a directory without it is not a copy. */
const completeMarker = "complete";

type Files = readonly (readonly [string, Buffer])[];
type Links = readonly (readonly [string, string])[];

/**
 * One bounded upstream correctness patch, applied before bundling or running Git. Reads and
 * checks the package from wherever `root` resolves it and writes a complete copy under a
 * temporary name. Then, holding the build lock, renames the copy into place unless a complete one
 * is already there, and repoints the `#isomorphic-git` link with one rename. A build never
 * deletes or replaces a published directory: when the digest's name is taken by an incomplete
 * one, the copy gets a name of its own.
 */
export function patchGitSource(root = resolve(import.meta.dirname, "..")) {
  assert.notEqual(
    process.platform,
    "win32",
    "building waffle-git from source needs Linux or macOS; Windows is not supported",
  );
  const installed = installedPackage(root);
  assertEntriesInPlace(
    root,
    installed,
    unchanged.concat(sources).map(([file]) => file),
  );
  // Check every file before the first write.
  const files = unchanged
    .map(
      ([file, expected]) =>
        [file, verified(root, file, readFileSync(join(installed, file)), expected)] as const,
    )
    .concat(
      sources.map(([file, expected]) => {
        const source = readFileSync(join(installed, file), "utf8");
        return [file, Buffer.from(patchSource(root, file, source, expected))] as const;
      }),
    );
  const manifest = JSON.parse(files[0][1].toString("utf8")) as {
    dependencies: Record<string, string>;
  };
  const links = dependencyLinks(installed, root, Object.keys(manifest.dependencies), files);
  const copies = resolve(root, patchedCopies);
  const name = digest(files, links);
  mkdirSync(copies, { recursive: true });
  const reusable = () =>
    readdirSync(copies)
      .sort()
      .find(
        (entry) =>
          (entry === name || entry.startsWith(`${name}.`)) &&
          complete(join(copies, entry), files, links),
      );
  const built = reusable() ? undefined : buildCopy(copies, files, links);
  const link = resolve(root, patchedPackage);
  withBuildLock(resolve(root, buildLock), () => {
    const entry = reusable() ?? publish(built ?? buildCopy(copies, files, links), name);
    const directory = join(copies, entry);
    linkAtomically(link, relative(dirname(link), join(directory, copyPath)), copies);
    assert.equal(realpathSync(link), join(realpathSync(directory), copyPath));
    assert.ok(complete(directory, files, links), `${directory} is not a complete copy`);
  });
  // Left over only when another build published the same copy first.
  if (built) rmSync(built, { recursive: true, force: true });
}

/**
 * Rename the finished copy at `temporary` to the digest `name`, or to a new name beside it when
 * an incomplete directory holds that one, and return the name it got.
 */
function publish(temporary: string, name: string) {
  const copies = dirname(temporary);
  const taken = unlessMissing(() => lstatSync(join(copies, name)));
  const published = taken ? `${name}.${randomBytes(8).toString("hex")}` : name;
  renameSync(temporary, join(copies, published));
  return published;
}

/**
 * Remove every copy but the one the link names, and whatever a killed build left. Run it only
 * when no build runs and nothing reads an older copy.
 */
export function cleanPatchedCopies(root = resolve(import.meta.dirname, "..")) {
  const copies = resolve(root, patchedCopies);
  if (!existsSync(copies)) return;
  withBuildLock(resolve(root, buildLock), () => {
    const link = resolve(root, patchedPackage);
    const current = unlessMissing(() => realpathSync(link));
    for (const entry of readdirSync(copies))
      if (current !== join(realpathSync(copies), entry, copyPath))
        rmSync(join(copies, entry), { recursive: true, force: true });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "clean") cleanPatchedCopies();
  else patchGitSource();
}

/** The real directory of the isomorphic-git that Node's lookup finds from `root`. */
export function installedPackage(root: string) {
  const directory = lookup("isomorphic-git", resolve(root));
  assert.ok(directory, `isomorphic-git is not installed for ${root}`);
  return directory;
}

/**
 * The real directory of package `name` as Node's lookup finds it from a module in `from`:
 * `from/node_modules` first, then each ancestor that is not itself a `node_modules`. This walks
 * the directories itself because `buffer` names a built-in module.
 */
function lookup(name: string, from: string) {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules", name);
    if (basename(directory) !== "node_modules" && existsSync(join(candidate, "package.json")))
      return realpathSync(candidate);
    if (dirname(directory) === directory) return undefined;
  }
}

/**
 * Where the copy's entries find their dependencies, resolved as Node resolves them for the
 * installed entries: from each entry's real directory, nested `node_modules` first. The copy's
 * `node_modules` holds the package root's; an entry directory that resolves a dependency
 * elsewhere, such as `managers/node_modules` or a `managers` linked outside the package, gets its
 * own link at `<directory>/node_modules/<name>`. `buffer`, which the patch imports, comes from
 * `root`, whose package declares it.
 */
function dependencyLinks(
  installed: string,
  root: string,
  dependencies: readonly string[],
  files: Files,
): Links {
  const top = new Map(
    dependencies.map((name) => {
      const target = lookup(name, installed);
      assert.ok(target, `${name} is not installed for ${installed}`);
      return [name, target] as const;
    }),
  );
  const buffer = lookup("buffer", resolve(root));
  assert.ok(buffer, `buffer is not installed for ${root}`);
  const directories = new Set(files.map(([file]) => posix.dirname(file)).filter((d) => d !== "."));
  const nested = Array.from(directories)
    .sort()
    .flatMap((directory) => {
      const real = realpathSync(join(installed, directory));
      return dependencies.flatMap((name) => {
        const target = lookup(name, real);
        return target && target !== top.get(name)
          ? [[`${directory}/node_modules/${name}`, target] as const]
          : [];
      });
    });
  const links: Links = Array.from(top, ([name, target]) => [`node_modules/${name}`, target]);
  return links.concat([["node_modules/buffer", buffer]], nested);
}

/**
 * Node resolves an entry's dependencies from its real directory, which the copy mirrors per
 * directory. A registry package never links an entry file elsewhere, so such an install is
 * refused rather than mirrored.
 */
function assertEntriesInPlace(root: string, installed: string, files: readonly string[]) {
  for (const file of files) {
    const real = realpathSync(join(installed, file));
    const directory = realpathSync(join(installed, posix.dirname(file)));
    assert.equal(
      dirname(real),
      directory,
      `isomorphic-git's ${file} links to ${real}, outside ${directory}. A registry install ` +
        `never links an entry file; reinstall it:\n  ${reinstall(root)}`,
    );
  }
}

function verified(root: string, file: string, content: Buffer, expected: string) {
  if (sha256(content) === expected) return content;
  assert.ok(!inPlaceMarks.some((mark) => content.includes(mark)), patchedInPlace(root, file));
  assert.fail(`unrecognized Git source: ${file}`);
}

/** Text that only an in-place Waffle patch puts into the upstream files: every hunk's comment,
 * the browser `Buffer` import, and the racy-index comment from before native Git's rule. */
const inPlaceMarks = ["// Waffle: ", browserBuffer, "racy-index window"];

/**
 * Earlier builds patched the installed files in place, and through Bun's global store possibly
 * every checkout that shares them. The only way back is a reinstall from a cache no such build
 * used.
 */
function patchedInPlace(root: string, file: string) {
  return (
    `isomorphic-git's ${file} was patched in place by an earlier Waffle build, which may also ` +
    `have changed Bun's shared store. Reinstall from a new cache, and keep that directory:\n` +
    `  ${reinstall(root)}`
  );
}

/** The shell command that reinstalls the workspace holding `root` from a new Bun cache. */
function reinstall(root: string) {
  let install = resolve(root);
  while (!existsSync(join(install, "bun.lock")) && dirname(install) !== install)
    install = dirname(install);
  if (!existsSync(join(install, "bun.lock"))) install = resolve(root);
  return (
    `cd '${install.replaceAll("'", "'\\''")}' && rm -rf node_modules packages/*/node_modules && ` +
    `BUN_INSTALL_CACHE_DIR="$(mktemp -d)" bun install --frozen-lockfile`
  );
}

function sha256(content: string | Buffer) {
  return createHash("sha256").update(content).digest("hex");
}

/** Names a copy by everything in it, so a changed hunk or dependency gets a new directory. */
function digest(files: Files, links: Links) {
  const hash = createHash("sha256");
  for (const [file, content] of files) hash.update(`${file}\0${sha256(content)}\0`);
  for (const [path, target] of links) hash.update(`${path}\0${target}\0`);
  return hash.digest("hex").slice(0, 16);
}

/** Apply one hunk, which an earlier hunk must not have rewritten, so none silently misses. */
function applyHunk(text: string, file: string, hunk: SourceHunk) {
  assert.equal(text.split(hunk.pristine).length, hunkCount(file, hunk) + 1, hunk.pristine);
  return text.replace(hunk.pristine, () => hunk.patched);
}

/** Apply every hunk to one upstream file after checking its pristine bytes. */
function patchSource(root: string, file: string, pristine: string, expected: string) {
  verified(root, file, Buffer.from(pristine), expected);
  assert.equal(pristine.split(original).length, file.startsWith("models/") ? 1 : 2);
  if (file === "index.js" || file === "index.cjs")
    assert.equal(pristine.split(incompleteMerge).length, 2);
  return (
    (file.endsWith(".js") ? browserBuffer : "") +
    hunks
      .reduce((text, hunk) => applyHunk(text, file, hunk), pristine)
      .replace(original, replacement)
      .replace(mergeLabel, headLabel)
      .replace(decodedAbort, binaryAbort)
      .replace(incompleteMerge, completeMerge)
      .replace(missingAbortPath, preservedAbortPath)
      .replace(missingAbortRemoval, completeAbortRemoval)
  );
}

/**
 * Whether `directory` holds this exact copy and nothing else: the same entries of the same kinds,
 * completion marker included, the same file contents and the same link targets.
 */
function complete(directory: string, files: Files, links: Links) {
  const copy = join(directory, copyPath);
  try {
    return (
      sameEntries(inventory(directory), expectedInventory(files, links)) &&
      files.every(([file, content]) => readFileSync(join(copy, file)).equals(content)) &&
      links.every(([path, target]) => readlinkSync(join(copy, path)) === target)
    );
  } catch {
    return false;
  }
}

/** Every entry under `directory`, without following links, by relative path and kind. */
function inventory(directory: string, prefix = "", found = new Map<string, string>()) {
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const path = posix.join(prefix, entry.name);
    found.set(path, kind(entry));
    if (entry.isDirectory()) inventory(directory, path, found);
  }
  return found;
}

function kind(entry: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }) {
  if (entry.isSymbolicLink()) return "link";
  if (entry.isDirectory()) return "directory";
  return entry.isFile() ? "file" : "other";
}

function sameEntries(found: ReadonlyMap<string, string>, expected: ReadonlyMap<string, string>) {
  if (found.size !== expected.size) return false;
  for (const [path, type] of found) if (expected.get(path) !== type) return false;
  return true;
}

/** The entries `inventory` finds in a complete copy. */
function expectedInventory(files: Files, links: Links) {
  const expected = new Map([[completeMarker, "file"]]);
  const add = (path: string, type: string) => {
    expected.set(path, type);
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent))
      expected.set(parent, "directory");
  };
  for (const [file] of files) add(posix.join(copyPath, file), "file");
  for (const [path] of links) add(posix.join(copyPath, path), "link");
  return expected;
}

/** Write the copy into a new temporary directory, completion marker last, and return it. */
function buildCopy(copies: string, files: Files, links: Links) {
  const temporary = mkdtempSync(join(copies, "tmp-"));
  for (const [file, content] of files) {
    const path = join(temporary, copyPath, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  for (const [path, target] of links) {
    mkdirSync(dirname(join(temporary, copyPath, path)), { recursive: true });
    symlinkSync(target, join(temporary, copyPath, path));
  }
  writeFileSync(join(temporary, completeMarker), "");
  return temporary;
}

/** Run `task` holding the build lock at `path`. */
function withBuildLock(path: string, task: () => void) {
  const lock = new DatabaseSync(path);
  try {
    lock.exec("PRAGMA busy_timeout = 120000");
    lock.exec("BEGIN EXCLUSIVE");
    try {
      task();
    } finally {
      lock.exec("ROLLBACK");
    }
  } finally {
    lock.close();
  }
}

/** Point the link at `path` to `target`, replacing an older link with one rename. */
function linkAtomically(path: string, target: string, copies: string) {
  if (unlessMissing(() => readlinkSync(path)) === target) return;
  const temporary = join(copies, "link.tmp");
  rmSync(temporary, { force: true });
  symlinkSync(target, temporary);
  renameSync(temporary, path);
}

/** `read()`, or `undefined` when the path does not exist yet. */
function unlessMissing<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function errorCode(error: unknown) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
