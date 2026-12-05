# Git stash follow-ups

Working notes for `packages/git`'s `stash`. Each item is one fix PR, compared with native Git 2.56.0 by a parity row that fails on `main` first.

## Keep the staged content when `stash pop --index` cannot apply the stash's index

Status: Done in [PR 998](https://github.com/ShaulLavo/waffle/pull/998); delete this entry once it merges. Owner: Git stash lane (Claude).

Native `stash apply --index` first applies the stash's index changes with `git apply --cached`. Where the index holds other content at a path the stash's index edits, the text patch is applied to that blob. When a hunk does not apply, native prints `patch failed: <path>:<line>`, `<path>: patch does not apply` and `conflicts in index. Try without --index.`, exits 128 and leaves the index, the stash and the work tree as they were, untracked files still stashed.

Waffle checks only the entries' existence and types before `--index`'s reset. It resets the index to HEAD, then refuses with `Your local changes … would be overwritten by merge` and `Index was not unstashed.`, so the staged blob is gone from the index (the work tree keeps its bytes). A stash with an untracked file also restores that file on the failure, where native leaves it stashed. This predates PR 988.

The fix applies the stash's index patch to each such index blob as `apply --cached` does, without fuzz, before the reset: a hunk that does not apply refuses with native's messages and changes nothing; one that applies goes on as native does. Parity rows: a staged edit that conflicts with the stash's index edit, the same with an untracked file in the stash, and a staged edit elsewhere in the file that the patch still applies over.

## Make `git diff` use xdiff's hunks

Status: Approved (2026-12-05), next after [PR 998](https://github.com/ShaulLavo/waffle/pull/998). Owner: Git stash lane (Claude).

`git diff` (`packages/git/src/git-diff.ts`) builds its hunks with jsdiff's `structuredPatch`. Where a diff has several equally short forms, such as an edit among repeated lines, jsdiff picks other lines as changed and as context than native's xdiff does, so the output differs from native Git's. PR 998 ports xdiff to `src/git-xdiff.ts` for `stash apply --index`.

The fix moves `git diff` onto `git-xdiff.ts` and its hunk grouping, shares that grouping with `git-apply.ts`, and drops the `diff` dependency. Parity rows: Sol's repeated-line repros from PR 998 (`p q r x×8 s t u v` with line 4 replaced, and `p q r x x x y s t u v` the same way), and an edit the indent heuristic slides, each failing on `main` first. Whether the xdiff port stays depends on the owner's licence decision on PR 998.

## Print `apply --cached`'s whitespace warnings in `stash apply --index`

Status: Approved (2026-12-05), after the `git diff` entry above. Owner: Git stash lane (Claude).

Native's `apply --cached`, run by `stash apply --index`, warns about each added line with a `core.whitespace` error (by default `blank-at-eol`, `space-before-tab` and `blank-at-eof`): `<stdin>:<line>: trailing whitespace.`, the line itself, and at the end `warning: <n> line(s) add(s) whitespace errors.`. `<line>` counts lines of the whole `diff-tree --binary` patch, headers included. Waffle prints none of these. The fix numbers the patch's lines as native writes them and prints the warnings in native's order, whether or not the patch then applies. Parity rows: a stash whose index adds a line with trailing whitespace, and one that adds a blank line at the end of the file.
