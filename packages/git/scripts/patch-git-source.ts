import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const original = "  return staleness\n}";
const replacement = `  // Full precision plus the racy-index window: coarse or equal timestamps cannot
  // prove equal content immediately after a write. Rehash these recent files.
  return staleness ||
    e.mtimeNanoseconds !== s.mtimeNanoseconds ||
    e.ctimeNanoseconds !== s.ctimeNanoseconds ||
    s.mtimeSeconds >= Math.floor(Date.now() / 1000) - 1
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

/**
 * The patched copy. The install is only read: Bun's global store shares one copy of each package
 * between every checkout on the machine, so a write into `node_modules` would change Git for
 * every other project. The copy sits in a `node_modules` directory of its own, so bundlers still
 * file its license comments under the package's name.
 */
export const patchedFiles = ".build/patched/node_modules/isomorphic-git";
/** The link to the copy that `#isomorphic-git` in `package.json` names. Node refuses an `imports`
 * target with a `node_modules` segment. */
export const patchedPackage = ".build/isomorphic-git";

/** Package files the copy needs unchanged: its manifest (module type, `sideEffects`) and the
 * CommonJS models entry that the `require` condition names. */
const unchanged = ["package.json", "models/index.cjs"];

/**
 * One bounded upstream correctness patch, applied before bundling or running Git. Reads the
 * package from wherever `root` resolves it and writes the patched files under `<root>/.build`.
 * The copy's own `node_modules` links to the directory that holds the installed package and its
 * dependencies, so those still load from the install.
 */
export function patchGitSource(root = resolve(import.meta.dirname, "..")) {
  const installed = installedPackage(root);
  const manifest: unknown = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.ok(manifest && typeof manifest === "object" && "version" in manifest);
  assert.equal(manifest.version, "1.44.5");
  // Check every source before the first write.
  const files = sources
    .map(([file, expected]) => {
      const patched = patchSource(file, readFileSync(join(installed, file), "utf8"), expected);
      return [file, Buffer.from(patched)] as const;
    })
    .concat(unchanged.map((file) => [file, readFileSync(join(installed, file))] as const));
  const output = resolve(root, patchedFiles);
  for (const [file, content] of files) writeAtomically(join(output, file), content);
  linkAtomically(join(output, "node_modules"), dirname(installed));
  linkAtomically(resolve(root, patchedPackage), relative(resolve(root, ".build"), output));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  patchGitSource();

/**
 * The real directory of the isomorphic-git that Node's lookup finds from `root`. Its dependencies
 * are its siblings in the enclosing `node_modules`, as both Bun's isolated and hoisted layouts
 * place them.
 */
export function installedPackage(root: string) {
  const lookup = createRequire(resolve(root, "package.json")).resolve.paths("isomorphic-git") ?? [];
  const found = lookup.find((directory) => existsSync(join(directory, "isomorphic-git/package.json")));
  assert.ok(found, `isomorphic-git is not installed for ${root}`);
  const directory = realpathSync(join(found, "isomorphic-git"));
  assert.equal(basename(dirname(directory)), "node_modules", `unexpected install: ${directory}`);
  assert.ok(
    !existsSync(join(directory, "node_modules")),
    `isomorphic-git has nested dependencies, which the patched copy cannot reach: ${directory}`,
  );
  return directory;
}

/** Apply every hunk to one upstream file after checking its pristine bytes. */
function patchSource(file: string, source: string, expected: string) {
  const pristine = pristineSource(file, source);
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
  return (
    (file.endsWith(".js") ? browserBuffer : "") +
    rawPathHunks
      .reduce((text, hunk) => text.replace(hunk.pristine, () => hunk.patched), pristine)
      .replace(original, replacement)
      .replace(mergeLabel, headLabel)
      .replace(decodedAbort, binaryAbort)
      .replace(incompleteMerge, completeMerge)
      .replace(missingAbortPath, preservedAbortPath)
      .replace(missingAbortRemoval, completeAbortRemoval)
  );
}

/** `source` without any hunk, so an install that an earlier in-place build patched still reads as
 * pristine. Such a build could have changed the shared store, which this keeps working. */
export function pristineSource(file: string, source: string) {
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
  return file.endsWith(".js") && withoutLabel.startsWith(browserBuffer)
    ? withoutLabel.slice(browserBuffer.length)
    : withoutLabel;
}

/**
 * Write `content` under a unique temporary name and rename it over `path`, so a reader sees the
 * old file or the new one, never a partial one. Concurrent builds write the same bytes, and an
 * interrupted run leaves at most a stray temporary file that the next run ignores.
 */
function writeAtomically(path: string, content: Buffer) {
  if (unlessMissing(() => readFileSync(path))?.equals(content)) return;
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Point the link at `path` to `target`, replacing an older link with one rename. */
function linkAtomically(path: string, target: string) {
  if (unlessMissing(() => readlinkSync(path)) === target) return;
  const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`;
  symlinkSync(target, temporary, "junction");
  try {
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** `read()`, or `undefined` when the path does not exist yet. */
function unlessMissing<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}
