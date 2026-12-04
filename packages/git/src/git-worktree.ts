import * as git from "#isomorphic-git";
import { absolute, GitFailure, type GitContext } from "./git-context";

type CheckoutOptions = Omit<Parameters<typeof git.checkout>[0], "fs" | "dir" | "gitdir" | "cache">;

/**
 * Upstream `checkout`, then remove the directories its deletions left empty, as native
 * `checkout_entry`'s `schedule_dir_for_removal` does. A deletion is a path the index had before
 * and no longer has. A local change upstream finds in a path it writes is refused as `clean`
 * refuses one.
 */
export async function checkoutWorktree(context: GitContext, options: CheckoutOptions) {
  const before = await git.listFiles(context);
  await git.checkout({ ...context, ...options }).catch((error: unknown) => {
    if (!(error instanceof git.Errors.CheckoutConflictError)) throw error;
    throw new GitFailure(`local changes would be overwritten: ${error.data.filepaths.join(" ")}`, 1);
  });
  if (options.dryRun) return;
  const after = new Set(await git.listFiles(context));
  await removeEmptiedDirectories(context, before.filter((path) => !after.has(path)));
}

/**
 * Remove the directories that deleting `paths` left empty, deepest first. Like native
 * (`symlinks.c` `remove_scheduled_dirs`, `clean.c` `remove_dirs`), a directory that cannot be
 * removed, because it still holds something or the caller may not, stays without an error, and
 * the command's working directory is never removed.
 */
export async function removeEmptiedDirectories(context: GitContext, paths: readonly string[]) {
  const parents = new Set<string>();
  for (const path of paths)
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1))
      parents.add(path.slice(0, end));
  const cwd = context.invocation.cwd;
  const deepestFirst = Array.from(parents).sort((left, right) => right.length - left.length);
  for (const parent of deepestFirst) {
    // By name, so a work tree at the root (`/`) compares as the working directory spells it.
    const directory = absolute(context.dir, parent);
    if (directory === cwd) continue;
    await context.fs.promises.rmdir(directory).catch(() => undefined);
  }
}
