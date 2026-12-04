import * as git from "isomorphic-git";
import { GitShallowManager } from "isomorphic-git/managers";
import { FileSystem } from "isomorphic-git/models";
import { GitFailure, type GitContext } from "./git-context";
import { NOT_UTF8 } from "./git-filesystem";

/** Native Git's `ref_rev_parse_rules`: the full refs a short name can mean, in priority order. */
const RULES = [
  (name: string) => name,
  (name: string) => `refs/${name}`,
  (name: string) => `refs/tags/${name}`,
  (name: string) => `refs/heads/${name}`,
  (name: string) => `refs/remotes/${name}`,
  (name: string) => `refs/remotes/${name}/HEAD`,
];

/** A full ref and the object it resolves to through any symbolic refs. */
export interface RefMatch {
  readonly ref: string;
  readonly oid: string;
}

/** A resolved revision. `ref` is set when the whole revision named a ref. */
export interface Revision {
  readonly oid: string;
  readonly ref?: string;
}

const FULL_OID = /^[0-9a-fA-F]{40}$/;
const SHORT_OID = /^[0-9a-fA-F]{4,39}$/;
/** Native reads at most five refs for one lookup, the final direct ref included
 * (`SYMREF_MAXDEPTH` in `refs_resolve_ref_unsafe`). */
const SYMREF_DEPTH = 5;

/**
 * Whether a name is a well-formed ref name, as native `check_refname_format` with one-level
 * names allowed. Every lookup checks it first, so a name never reaches a path outside `.git`.
 */
export function isRefName(name: string) {
  return (
    name !== "" &&
    name !== "@" &&
    !/[~^:?*[\\]/.test(name) &&
    !Array.from(name).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127;
    }) &&
    !name.includes("..") &&
    !name.includes("@{") &&
    !name.endsWith(".") &&
    name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

/**
 * The refs a name abbreviates that resolve to an object, in native Git's order, like native
 * `dwim_ref`. A directory, a dangling symbolic ref or a file that is not a ref does not count.
 */
export async function matchingRefs(context: GitContext, name: string): Promise<RefMatch[]> {
  if (!isRefName(name)) return [];
  const packed = await packedRefs(context);
  const found: RefMatch[] = [];
  for (const rule of RULES) {
    const ref = rule(name);
    const oid = await readRef(context, packed, ref, 0);
    if (oid) found.push({ ref, oid });
  }
  return found;
}

/** The object one exact full ref resolves to, or undefined. */
export async function exactRef(context: GitContext, ref: string) {
  return isRefName(ref) ? readRef(context, await packedRefs(context), ref, 0) : undefined;
}

/**
 * `.git/packed-refs` maps names to objects, one `<oid> <name>` line each; `#` lines are
 * headers and `^<oid>` lines peel the tag above. Lines end at LF and nothing else is stripped,
 * so a name may end in U+2029. A name that is not valid UTF-8 is refused like a loose one.
 * Upstream's patched reader does the same, but importing it would bundle a second copy of
 * upstream's ref manager.
 */
export async function packedRefs(context: GitContext) {
  const path = `${context.dir}/.git/packed-refs`;
  const bytes = await readBytes(context, path);
  const refs = new Map<string, string>();
  for (const line of lines(bytes ?? new Uint8Array())) {
    const space = line.indexOf(0x20);
    const oid = new TextDecoder().decode(line.subarray(0, space));
    if (space !== 40 || !FULL_OID.test(oid)) continue;
    refs.set(packedName(path, line.subarray(space + 1)), oid.toLowerCase());
  }
  return refs;
}

/** The lines of a file, without their LF; a final LF ends the last line. */
function lines(bytes: Uint8Array) {
  const result: Uint8Array[] = [];
  for (let start = 0; start < bytes.length; ) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline < 0 ? bytes.length : newline;
    result.push(bytes.subarray(start, end));
    start = end + 1;
  }
  return result;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function packedName(path: string, name: Uint8Array) {
  try {
    return strictUtf8.decode(name);
  } catch {
    throw new GitFailure(`EILSEQ: ${path}: ${showRaw(name)}: ${NOT_UTF8}`, 128);
  }
}

/** A name with each byte that is not part of a valid UTF-8 sequence spelled `\xNN`. */
function showRaw(bytes: Uint8Array) {
  let shown = "";
  for (let start = 0; start < bytes.length; ) {
    // The count of leading one bits in the lead byte is the sequence length.
    const size = Math.max(1, Math.clz32(~(bytes[start]! << 24)));
    try {
      shown += strictUtf8.decode(bytes.subarray(start, start + size));
      start += size;
    } catch {
      shown += `\\x${bytes[start]!.toString(16).padStart(2, "0")}`;
      start += 1;
    }
  }
  return shown;
}

async function readBytes(context: GitContext, path: string) {
  try {
    const contents = await context.fs.promises.readFile(path);
    return typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && MISSING.has(String(error.code)))
      return undefined;
    throw error;
  }
}

/** Read one exact ref, loose before packed, following symbolic refs. */
async function readRef(
  context: GitContext,
  packed: Map<string, string>,
  ref: string,
  depth: number,
): Promise<string | undefined> {
  if (depth >= SYMREF_DEPTH) return undefined;
  const value = (await looseRef(context, ref)) ?? packed.get(ref);
  if (value === undefined) return undefined;
  if (!value.startsWith("ref:")) return LOOSE_OID.exec(value)?.[0].toLowerCase();
  // Native copies the target as a C string, so it ends at a NUL.
  const target = value.slice("ref:".length).replace(/^[\t\n\r ]+/u, "").split("\0")[0]!;
  if (!isRefName(target)) return undefined;
  return readRef(context, packed, target, depth + 1);
}

/**
 * A ref's object ID as native `parse_loose_ref_contents` reads it: either case, then the end of
 * the contents, a NUL or whitespace, so FETCH_HEAD's tab-separated metadata is allowed.
 */
const LOOSE_OID = /^[0-9a-fA-F]{40}(?![^\0\t\n\r ])/u;

const MISSING = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

/**
 * A loose ref file's contents without trailing whitespace, which native
 * `parse_loose_ref_contents` strips with Git's ASCII `isspace`: space, tab, LF and CR. U+2028
 * and U+2029 are part of a ref name. `packed-refs` lines end at LF.
 */
async function looseRef(context: GitContext, ref: string) {
  try {
    const text = await context.fs.promises.readFile(`${context.dir}/.git/${ref}`, "utf8");
    return String(text).replace(/[\t\n\r ]+$/u, "");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && MISSING.has(String(error.code)))
      return undefined;
    throw error;
  }
}

/** The objects a hexadecimal prefix of 4 to 39 digits could name: none, one, or all of them. */
async function prefixObjects(context: GitContext, prefix: string): Promise<string[]> {
  if (!SHORT_OID.test(prefix)) return [];
  try {
    return [await git.expandOid({ ...context, oid: prefix.toLowerCase() })];
  } catch (error) {
    if (error instanceof git.Errors.NotFoundError) return [];
    if (error instanceof git.Errors.AmbiguousError) return error.data.matches;
    throw error;
  }
}

/** The object a unique hexadecimal prefix names, like native `get_short_oid`; an ambiguous
 * prefix is refused. */
export async function abbreviatedObject(context: GitContext, prefix: string) {
  const [oid, ...others] = await prefixObjects(context, prefix);
  if (others.length)
    throw new GitFailure(`ambiguous object prefix '${prefix}'; use a longer object ID`, 128);
  return oid;
}

/**
 * Resolve a revision as native `get_oid` does: a full object ID, else the first ref the name
 * abbreviates, else a unique object ID prefix, optionally followed by `~<n>` and `^<n>` steps.
 * `@` means `HEAD`. Returns undefined when nothing matches, when a prefix is ambiguous, and when
 * a step reaches a missing object or one that is not a commit.
 */
export async function resolveRevision(
  context: GitContext,
  revision: string,
): Promise<Revision | undefined> {
  // `s`: a ref name may hold U+2028 or U+2029, which `.` would not match.
  const [, base = "", steps = ""] = /^(.+?)((?:[~^]\d*)*)$/su.exec(revision) ?? [];
  const named = await baseRevision(context, base === "@" ? "HEAD" : base, steps !== "");
  if (!named || !steps) return named;
  const shallow = await shallowCommits(context);
  let oid: string | undefined = named.oid;
  for (const [, kind, count] of steps.matchAll(/([~^])(\d*)/gu)) {
    if (oid === undefined) return undefined;
    oid = await ancestor(context, shallow, oid, kind, count === "" ? 1 : Number(count));
  }
  return oid === undefined ? undefined : { oid };
}

/** A base followed by steps must be a commit, so like native `GET_OID_COMMITTISH` an ambiguous
 * prefix resolves when exactly one candidate object peels to a commit. Candidates are counted
 * before peeling, so a tag and the commit it names are two. */
async function baseRevision(
  context: GitContext,
  name: string,
  committish: boolean,
): Promise<Revision | undefined> {
  if (FULL_OID.test(name)) return { oid: name.toLowerCase() };
  const [match] = await matchingRefs(context, name);
  if (match) return match;
  const candidates = await prefixObjects(context, name);
  if (candidates.length === 1) return { oid: candidates[0]! };
  if (!committish) return undefined;
  const commits = await Promise.all(Array.from(candidates, (oid) => commitOf(context, oid)));
  const [commit, ...others] = commits.filter((oid) => oid !== undefined);
  return commit === undefined || others.length ? undefined : { oid: commit };
}

/** `~<n>` follows first parents n times; `^<n>` takes the nth parent, and `^0` the commit. */
async function ancestor(
  context: GitContext,
  shallow: ReadonlySet<string>,
  oid: string,
  kind: string | undefined,
  count: number,
) {
  const commit = await commitOf(context, oid);
  if (commit === undefined || count === 0) return commit;
  if (kind === "^") return (await parents(context, shallow, commit))[count - 1];
  let current: string | undefined = commit;
  for (let step = 0; step < count && current !== undefined; step++)
    current = (await parents(context, shallow, current))[0];
  return current;
}

/** A commit's parents; like native's shallow grafts, a commit in `.git/shallow` has none. */
async function parents(context: GitContext, shallow: ReadonlySet<string>, commit: string) {
  if (shallow.has(commit)) return [];
  return (await git.readCommit({ ...context, oid: commit })).commit.parent;
}

/**
 * The boundary commits of a shallow repository, through upstream's reader, which the merge base
 * walk also uses. Patched, it reads `.git/shallow` as native `is_repository_shallow` does and
 * fails the command on a record without an object ID. Native reads the file the first time it
 * parses any commit, so `commitOf` reads it, and `merge`, which native has parse a commit
 * before it resolves its argument, reads it first.
 */
export async function shallowCommits(context: GitContext): Promise<ReadonlySet<string>> {
  return GitShallowManager.read({ fs: new FileSystem(context.fs), gitdir: `${context.dir}/.git` });
}

/** The commit a resolved object names, peeling annotated tags; undefined for a missing
 * object or one that is not a commit. */
export async function commitOf(context: GitContext, oid: string) {
  // Native parses `.git/shallow` the first time it parses a commit, so a bad record fails here.
  await shallowCommits(context);
  try {
    return (await git.readCommit({ ...context, oid })).oid;
  } catch (error) {
    if (error instanceof git.Errors.NotFoundError || error instanceof git.Errors.ObjectTypeError)
      return undefined;
    throw error;
  }
}

/**
 * The remote-tracking refs a remote-only branch name maps to through each configured remote's
 * fetch refspecs, as native `unique_tracking_name` finds them for checkout's guess.
 */
export async function trackingRefs(context: GitContext, name: string) {
  const branch = `refs/heads/${name}`;
  if (!isRefName(branch)) return [];
  const found: { remote: string; ref: string; oid: string }[] = [];
  for (const { remote } of await git.listRemotes(context)) {
    const specs: unknown[] = await git.getConfigAll({ ...context, path: `remote.${remote}.fetch` });
    // Native `query_refspecs` takes the first refspec that maps the branch.
    const ref = specs.map((spec) => mapRefspec(String(spec), branch)).find(Boolean);
    const oid = ref && (await exactRef(context, ref));
    if (ref && oid) found.push({ remote, ref, oid });
  }
  return found;
}

/** Map a ref through one fetch refspec (`[+]<src>:<dst>`, with at most one `*` each side). */
function mapRefspec(spec: string, ref: string) {
  const [source, destination] = spec.replace(/^\+/u, "").split(":");
  if (!source || !destination || source.startsWith("^")) return undefined;
  const star = source.indexOf("*");
  if (star < 0) return source === ref ? destination : undefined;
  const prefix = source.slice(0, star);
  const suffix = source.slice(star + 1);
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix) || ref.length < source.length - 1)
    return undefined;
  // Splice rather than `String#replace`, whose replacement string would expand `$$` and `$&`.
  const at = destination.indexOf("*");
  const middle = ref.slice(prefix.length, ref.length - suffix.length);
  return at < 0 ? destination : destination.slice(0, at) + middle + destination.slice(at + 1);
}
