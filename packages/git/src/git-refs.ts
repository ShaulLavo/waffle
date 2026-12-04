/// <reference path="./isomorphic-git-patched.d.ts" />
import * as git from "#isomorphic-git";
import { checkRefnameFormat, readLooseRef, readPackedRefs, type PackedRefs } from "#isomorphic-git";
import { GitShallowManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import { GitFailure, type GitContext } from "./git-context";
import { createHeld, warn, withLockFile } from "./git-index";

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
 * Upstream's patched ref manager checks symbolic-ref targets with the same function.
 */
export const isRefName: (name: string) => boolean = checkRefnameFormat;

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
 * How `ref` itself is stored, read as native `refs_resolve_ref_unsafe` reads it with
 * `RESOLVE_REF_NO_RECURSE`: "symbolic" for a loose `ref:` file, whatever its target,
 * "direct" for an object ID, loose or packed, and undefined when there is no such ref or its
 * loose file holds neither.
 */
export async function ownRef(context: GitContext, ref: string) {
  if (!isRefName(ref)) return undefined;
  const loose = await looseRef(context, ref);
  if (loose === undefined) return (await packedRefs(context)).has(ref) ? "direct" : undefined;
  if (loose.startsWith("ref:")) return "symbolic";
  return LOOSE_OID.test(loose) ? "direct" : undefined;
}

/**
 * Delete one full ref as native `files_transaction_prepare` and `files_transaction_finish` do
 * (refs/files-backend.c, Git v2.56.0). Every lock is taken and the loose ref read before
 * anything is published, so a delete that cannot finish changes nothing:
 *
 * 1. `<ref>.lock`, then the loose ref is read under it. A directory in its place is not a loose
 *    ref: native reads the packed one instead and leaves the directory.
 * 2. `packed-refs.lock`. Only when `packed-refs` holds the ref is it rewritten, written in full
 *    to `packed-refs.new` first (`packed_transaction_prepare`), so a failed write changes
 *    nothing. When `packed-refs` is a symbolic link, the lock, the staging file and the rename
 *    are beside the file it names, so the link stays.
 * 3. Only then, as `files_transaction_finish` does, the reflog is removed with the directories
 *    that emptied, `packed-refs.new` is renamed over `packed-refs`, the loose ref is removed, the
 *    locks are released, and the parent directories the delete emptied are removed, up to
 *    `refs/<kind>/`.
 *
 * A lock or write that fails exits 1, as native `could not delete reference`; a `packed-refs`
 * file native cannot read exits 128.
 */
export async function deleteRef(context: GitContext, ref: string) {
  const loose = `${context.gitdir}/${ref}`;
  try {
    await refStep(ref, () => makeParents(context, ref));
    const locked = () => deleteLocked(context, ref, loose);
    await refStep(ref, () => withLockFile(context, `${loose}.lock`, locked), "cannot lock ref");
  } catch (error) {
    throw error instanceof RefsUnreadable ? error.cause : error;
  }
  await removeEmptyParents(context, "", ref);
}

/** Under `<ref>.lock`: read the loose ref, then take `packed-refs.lock` and publish. */
async function deleteLocked(context: GitContext, ref: string, loose: string) {
  const file = await isLooseFile(context, loose);
  const packed = await lockTarget(context, `${context.gitdir}/packed-refs`);
  const publish = async () => {
    const staged = await stagePackedRefs(context, ref, packed);
    try {
      await deleteReflog(context, ref);
      await staged?.publish();
    } finally {
      await staged?.discard();
    }
    if (file) await unlinkIfPresent(context, loose);
  };
  await refStep(ref, () => withLockFile(context, `${packed}.lock`, publish));
}

/**
 * Native `resolve_symlink` (lockfile.c), which every lock but a ref's own runs on its path:
 * follow up to five symbolic links by name, a relative one from the link's directory, and stop
 * at the first path that is not a link. The result may not exist.
 */
async function lockTarget(context: GitContext, path: string) {
  let resolved = path;
  for (let depth = 0; depth < 5; depth++) {
    const link = await context.fs.promises.readlink(resolved).catch(() => undefined);
    if (link === undefined) break;
    resolved = link.startsWith("/") ? link : resolved.slice(0, resolved.lastIndexOf("/") + 1) + link;
  }
  return resolved;
}

/**
 * Native `files_transaction_finish` removes a deleted ref's reflog first, while it holds the
 * locks, and then the reflog directories that emptied. A reflog that cannot be removed only
 * warns, as `unlink_or_warn` does, and keeps its directories; a missing one is not an error, so
 * the empty directories still go.
 */
async function deleteReflog(context: GitContext, ref: string) {
  const path = `${context.gitdir}/logs/${ref}`;
  try {
    await context.fs.promises.unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      const reason = error instanceof Error ? error.message : String(error);
      await warn(context, `warning: unable to unlink '${path}': ${reason}\n`);
      return;
    }
  }
  await removeEmptyParents(context, "logs/", ref);
}

/** A failed filesystem step of a delete, reported as native `could not delete reference`. */
async function refStep<T>(ref: string, step: () => Promise<T>, prefix = ""): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof RefsUnreadable) throw error;
    if (error instanceof GitFailure && error.status === 1) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    const detail = prefix ? `${prefix} '${ref}': ${reason}` : reason;
    throw new GitFailure(`could not delete reference ${ref}: ${detail}`, 1);
  }
}

/** A `packed-refs` file native cannot read: native dies, so its error exits 128 unwrapped. */
class RefsUnreadable extends Error {}

/**
 * Write `packed-refs` without `ref` to `packed-refs.new` beside `path`, the file once its links
 * are resolved, or return undefined when `packed-refs` does not hold the ref. `publish` renames
 * the staged file into place; `discard` removes it unless it was published.
 */
async function stagePackedRefs(context: GitContext, ref: string, path: string) {
  let rewritten: Uint8Array | null;
  try {
    rewritten = (await packedRefs(context)).without([ref]);
  } catch (error) {
    throw new RefsUnreadable("packed-refs", { cause: error });
  }
  if (!rewritten) return undefined;
  const temporary = `${path}.new`;
  const { promises } = context.fs;
  const held = context.cache.heldFiles;
  await createHeld(context, temporary);
  let staged = true;
  const discard = async () => {
    if (!staged) return;
    staged = false;
    // Given up before it is removed, so a signal in between never removes another's file.
    held?.delete(temporary);
    await promises.unlink(temporary).catch(() => undefined);
  };
  try {
    await promises.writeFile(temporary, rewritten);
  } catch (error) {
    await discard();
    throw error;
  }
  const publish = async () => {
    await promises.rename(temporary, path);
    staged = false;
    held?.delete(temporary);
  };
  return { publish, discard };
}

async function isLooseFile(context: GitContext, path: string) {
  try {
    return !(await context.fs.promises.lstat(path)).isDirectory();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function unlinkIfPresent(context: GitContext, path: string) {
  try {
    await context.fs.promises.unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

/** Native `safe_create_leading_directories` for the lock: a packed ref may have no directory. */
async function makeParents(context: GitContext, ref: string) {
  const parts = ref.split("/").slice(0, -1);
  for (const [index] of parts.entries()) {
    try {
      await context.fs.promises.mkdir(`${context.gitdir}/${parts.slice(0, index + 1).join("/")}`);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
}

/** Native `try_remove_empty_parents`: below `refs/<kind>/`, deepest first, until one stays.
 * `base` is "" for the ref's directories and "logs/" for its reflog's. */
async function removeEmptyParents(context: GitContext, base: string, ref: string) {
  const parts = ref.split("/");
  for (let end = parts.length - 1; end > 2; end--) {
    try {
      await context.fs.promises.rmdir(`${context.gitdir}/${base}${parts.slice(0, end).join("/")}`);
    } catch {
      return;
    }
  }
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}

/**
 * `.git/packed-refs`, read by the same functions as upstream's patched ref manager, which follow
 * native `refs/packed-backend.c`. A malformed header or end of file, or a name that is not valid
 * UTF-8, fails the command with exit 128.
 */
export async function packedRefs(context: GitContext): Promise<PackedRefs> {
  const path = `${context.gitdir}/packed-refs`;
  return readPackedRefs(await readBytes(context, path), path);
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
  packed: PackedRefs,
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
 *
 * Like native `files_read_raw_ref`, a symbolic link whose target is a ref name under `refs/` is a
 * symbolic ref to that name, and any other link is read through. A link that cannot be read is a
 * broken ref (`""`): only a missing path falls back to `packed-refs`. Upstream's patched
 * `GitRefManager.resolve` reads loose refs with the same function, so a checkout installs the
 * commit this lookup found.
 */
function looseRef(context: GitContext, ref: string) {
  return readLooseRef(context.fs.promises, context.gitdir, ref);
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
  return GitShallowManager.read({ fs: new FileSystem(context.fs), gitdir: context.gitdir });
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

/**
 * A ref update that another command's lock refused. `text` is native's message without its
 * `error: ` or `fatal: ` prefix. Thrown, it ends the command as native `die` does; a step that
 * native only reports prints it as an error instead.
 */
export class RefLockFailure extends GitFailure {
  constructor(readonly text: string) {
    super(`fatal: ${text}\n`, 128, true);
  }
}

/** A loose ref file held under its lock, as native `lock_ref_for_update` holds it. */
export interface RefLock {
  /** Store `value` unless the ref already holds it, read through a link, as native
   * `lock_ref_for_update` skips an update to the value a ref has. */
  update(value: string): Promise<void>;
  /** Write `contents` to the lock, as native `write_ref_to_lockfile` prepares an update. */
  write(contents: string): Promise<void>;
  /** Rename the written lock over the ref, as native `commit_ref` does. */
  rename(): Promise<void>;
  /** `write`, then `rename`. */
  commit(contents: string): Promise<void>;
  /** Remove the lock unless it was committed. */
  release(): Promise<void>;
}

/**
 * Take `<path>.lock`, created exclusively, for the ref `name` stored at `path`. The value is
 * renamed into place, so a symbolic link at `path` is replaced, never written through. Another
 * command's lock fails with native's `cannot lock ref` message and is never removed. As native
 * `lock_raw_ref` does once it holds the lock, a tree of empty directories at `path` is removed
 * and any other directory there refuses the lock, before anything is written.
 */
export async function lockRef(
  context: GitContext,
  name: string,
  path = `${context.gitdir}/${name}`,
): Promise<RefLock> {
  const lock = `${path}.lock`;
  try {
    await createHeld(context, lock);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    throw new RefLockFailure(
      `cannot lock ref '${name}': Unable to create '${lock}': File exists.\n\nAnother git process seems to be running in this repository, or the lock file may be stale`,
    );
  }
  let held = true;
  const give = () => {
    held = false;
    context.cache.heldFiles?.delete(lock);
  };
  try {
    await clearRefDirectory(context, name, path);
  } catch (error) {
    give();
    await context.fs.promises.unlink(lock).catch(() => undefined);
    throw error;
  }
  const write = (contents: string) => context.fs.promises.writeFile(lock, contents);
  const rename = async () => {
    await context.fs.promises.rename(lock, path);
    give();
  };
  const commit = async (contents: string) => {
    await write(contents);
    await rename();
  };
  return {
    write,
    rename,
    commit,
    async update(value) {
      if ((await currentValue(path)) !== value) await commit(`${value}\n`);
    },
    async release() {
      if (!held) return;
      give();
      await context.fs.promises.unlink(lock).catch(() => undefined);
    },
  };

  async function currentValue(file: string) {
    try {
      return String(await context.fs.promises.readFile(file, "utf8")).trim();
    } catch {
      return undefined;
    }
  }
}

/** Run `step` holding `name`'s lock, which is released however `step` ends. */
/**
 * Native `lock_raw_ref` on a directory in a ref's place: a tree of empty directories is removed,
 * and anything else blocks the ref. Native names the directory from the work tree's top level.
 */
async function clearRefDirectory(context: GitContext, name: string, path: string) {
  const stats = await context.fs.promises.lstat(path).catch(() => undefined);
  if (!stats?.isDirectory()) return;
  if (await removeEmptyTree(context, path)) return;
  const shown = path.startsWith(`${context.dir}/`) ? path.slice(context.dir.length + 1) : path;
  throw new RefLockFailure(
    `cannot lock ref '${name}': there is a non-empty directory '${shown}' blocking reference '${name}'`,
  );
}

/** Remove a tree of empty directories; whether it was one. */
async function removeEmptyTree(context: GitContext, path: string): Promise<boolean> {
  for (const name of await context.fs.promises.readdir(path)) {
    const child = `${path}/${name}`;
    if (!(await context.fs.promises.lstat(child)).isDirectory()) return false;
    if (!(await removeEmptyTree(context, child))) return false;
  }
  await context.fs.promises.rmdir(path);
  return true;
}

export async function withRefLock<T>(
  context: GitContext,
  name: string,
  step: (lock: RefLock) => Promise<T>,
  path?: string,
): Promise<T> {
  const lock = await lockRef(context, name, path);
  try {
    return await step(lock);
  } finally {
    await lock.release();
  }
}

/**
 * Native `refs_update_ref` without `REF_NO_DEREF`, as `merge` and `reset` record `ORIG_HEAD`:
 * under the ref's lock, a symbolic `ref: <name>` stays and the ref it names is updated under
 * that ref's own lock; otherwise `name` itself gets the value. The referent's reflog is not
 * written yet. A lock another command holds fails with native's `update_ref failed` message.
 */
export async function updateRefThrough(context: GitContext, name: string, value: string) {
  try {
    await withRefLock(context, name, async (lock) => {
      const referent = symbolicTarget(await looseRef(context, name));
      if (referent === undefined) return lock.update(value);
      await makeParents(context, referent);
      await withRefLock(context, referent, (target) => target.update(value));
    });
  } catch (error) {
    if (!(error instanceof RefLockFailure)) throw error;
    throw new RefLockFailure(`update_ref failed for ref '${name}': ${error.text}`);
  }
}

/** The ref a loose `ref:` value names, read as `readRef` reads it, when it is a valid name. */
function symbolicTarget(value: string | undefined) {
  if (!value?.startsWith("ref:")) return undefined;
  const target = value.slice("ref:".length).replace(/^[\t\n\r ]+/u, "").split("\0")[0]!;
  return isRefName(target) ? target : undefined;
}

/**
 * Native `reset` records where HEAD was as `ORIG_HEAD` and only reports a ref it cannot lock:
 * the reset stands, and so does the command it is part of.
 */
export async function recordOrigHead(context: GitContext, head: string) {
  try {
    await updateRefThrough(context, "ORIG_HEAD", head);
  } catch (error) {
    if (!(error instanceof RefLockFailure)) throw error;
    await warn(context, `error: ${error.text}\n`);
  }
}

/**
 * Native `refs_delete_ref` with `REF_NO_DEREF` for a pseudoref, as the merge and sequencer
 * cleanups run it: under `<name>.lock`, remove `name` itself, a link included, and only while it
 * still holds `oid` when one is given, so a value another command stored since stays. A lock
 * another command holds is only reported, as those callers report it, and both the ref and the
 * lock stay. Whether this removed the ref.
 */
export async function deletePseudoref(context: GitContext, name: string, oid?: string) {
  const path = `${context.gitdir}/${name}`;
  try {
    return await withRefLock(context, name, async () => {
      if (oid !== undefined && (await exactRef(context, name)) !== oid) return false;
      // Like native's unchecked unlink, a file that cannot be removed stays.
      return context.fs.promises.unlink(path).then(
        () => true,
        () => false,
      );
    });
  } catch (error) {
    if (!(error instanceof RefLockFailure)) throw error;
    await warn(context, `error: ${error.text}\n`);
    return false;
  }
}

/**
 * Whether another command holds `name`'s lock, reported as native reports a delete it could not
 * lock. The lock this takes to find out is released at once.
 */
export async function refLocked(context: GitContext, name: string) {
  try {
    await withRefLock(context, name, async () => undefined);
    return false;
  } catch (error) {
    if (!(error instanceof RefLockFailure)) throw error;
    await warn(context, `error: ${error.text}\n`);
    return true;
  }
}

/**
 * Delete `ref` as `deleteRef` does, for a caller that already holds `<ref>.lock`: the loose ref,
 * its packed entry under `packed-refs.lock`, and its reflog.
 */
export async function deleteHeldRef(context: GitContext, ref: string) {
  try {
    await refStep(ref, () => deleteLocked(context, ref, `${context.gitdir}/${ref}`));
  } catch (error) {
    throw error instanceof RefsUnreadable ? error.cause : error;
  }
  await removeEmptyParents(context, "", ref);
}
