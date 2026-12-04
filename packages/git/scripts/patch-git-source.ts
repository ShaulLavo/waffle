import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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
 * The patched package, which `#isomorphic-git` in `package.json` names. The install is only read:
 * Bun's global store shares one copy of each package between every checkout on the machine, so
 * writing into `node_modules` could change Git for other projects.
 */
export const PATCHED = ".build/isomorphic-git";

/** Package files the patched copy needs beside the patched sources, copied unchanged. */
const unchanged = ["package.json", "LICENSE.md", "models/index.cjs"];

/**
 * Read the pristine package from wherever `root` resolves it, patch it, and publish the result at
 * `<root>/.build/isomorphic-git`: a link to `node_modules/isomorphic-git` inside a directory
 * named by its content, laid out as Bun lays out a store entry. Beside the package, that
 * `node_modules` links each dependency to the copy the original resolves, so dependencies still
 * load from the install, and bundlers still attribute the package's license comments to it.
 */
export function patchGitSource(root = resolve(import.meta.dirname, "..")) {
  const source = realpathSync(resolve(root, "node_modules/isomorphic-git"));
  const manifest: unknown = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  assert.ok(manifest && typeof manifest === "object" && "version" in manifest);
  assert.equal(manifest.version, "1.44.5");
  const files = sources
    .map(([file, expected]) => [file, patchFile(file, readFileSync(join(source, file), "utf8"), expected)])
    .concat(unchanged.map((file) => [file, readFileSync(join(source, file), "utf8")]));
  const dependencies = "dependencies" in manifest && manifest.dependencies ? manifest.dependencies : {};
  const links = Object.keys(dependencies)
    .concat("buffer")
    .flatMap((name) => {
      const target = installedPackage(name, [source, root]);
      return target ? [[name, target]] : [];
    });
  publish(resolve(root, PATCHED), files as [string, string][], links as [string, string][]);
}

function patchFile(file: string, pristine: string, expected: string) {
  assert.equal(
    createHash("sha256").update(pristine).digest("hex"),
    expected,
    `unrecognized Git source: ${file}; reinstall node_modules if an earlier build patched it in place`,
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

/**
 * The real directory of package `name` as Node's lookup finds it from the first of `from` that
 * can: `<ancestor>/node_modules/<name>` for each ancestor that is not itself a `node_modules`.
 * Names like `buffer` shadow a built-in, so this walks the directories itself.
 */
function installedPackage(name: string, from: readonly string[]) {
  for (const start of from)
    for (let directory = start; ; directory = dirname(directory)) {
      const candidate = join(directory, "node_modules", name);
      if (basename(directory) !== "node_modules" && existsSync(join(candidate, "package.json")))
        return realpathSync(candidate);
      if (dirname(directory) === directory) break;
    }
  return undefined;
}

/**
 * Publish the patched package at `output` without a partial state: write it under a temporary
 * name, rename it to a directory named by its content, then repoint the `output` link with a
 * rename. An interrupted run leaves only a temporary directory; concurrent runs write the same
 * content and the first rename wins.
 */
export function publish(
  output: string,
  files: readonly (readonly [string, string])[],
  links: readonly (readonly [string, string])[],
) {
  // The script's own bytes name the layout, so a changed layout never reuses an older directory.
  const digest = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url)));
  for (const [file, content] of files) digest.update(`${file}\0${content}\0`);
  for (const [name, target] of links) digest.update(`${name}\0${target}\0`);
  const published = `${output}-${digest.digest("hex").slice(0, 16)}`;
  const unique = `${process.pid}-${randomUUID()}`;
  if (!existsSync(published)) {
    const temporary = `${output}.tmp-${unique}`;
    try {
      for (const [file, content] of files) {
        const path = join(temporary, "node_modules/isomorphic-git", file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
      for (const [name, target] of links) {
        const path = join(temporary, "node_modules", name);
        mkdirSync(dirname(path), { recursive: true });
        symlinkSync(target, path, "junction");
      }
      renameInto(temporary, published);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  const link = `${output}.link-${unique}`;
  symlinkSync(join(published, "node_modules/isomorphic-git"), link, "junction");
  try {
    renameSync(link, output);
  } finally {
    rmSync(link, { force: true });
  }
}

/** Rename a finished directory into place; a concurrent run that got there first wrote the same
 * content, so its copy stands. */
function renameInto(temporary: string, published: string) {
  try {
    renameSync(temporary, published);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if ((code !== "EEXIST" && code !== "ENOTEMPTY") || !existsSync(published)) throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  patchGitSource();
