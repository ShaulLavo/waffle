# Git stash follow-ups

Working notes for `packages/git`'s `stash`. Each item is one fix PR, compared with native Git 2.56.0 by a parity row that fails on `main` first.

## Keep the staged content when `stash pop --index` cannot apply the stash's index

Status: Done in [PR 998](https://github.com/ShaulLavo/waffle/pull/998); delete this entry once it merges. Owner: Git stash lane (Claude).

Native `stash apply --index` first applies the stash's index changes with `git apply --cached`. Where the index holds other content at a path the stash's index edits, the text patch is applied to that blob. When a hunk does not apply, native prints `patch failed: <path>:<line>`, `<path>: patch does not apply` and `conflicts in index. Try without --index.`, exits 128 and leaves the index, the stash and the work tree as they were, untracked files still stashed.

Waffle checks only the entries' existence and types before `--index`'s reset. It resets the index to HEAD, then refuses with `Your local changes … would be overwritten by merge` and `Index was not unstashed.`, so the staged blob is gone from the index (the work tree keeps its bytes). A stash with an untracked file also restores that file on the failure, where native leaves it stashed. This predates PR 988.

The fix applies the stash's index patch to each such index blob as `apply --cached` does, without fuzz, before the reset: a hunk that does not apply refuses with native's messages and changes nothing; one that applies goes on as native does. Parity rows: a staged edit that conflicts with the stash's index edit, the same with an untracked file in the stash, and a staged edit elsewhere in the file that the patch still applies over.
