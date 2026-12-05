# Git

Owned follow-up work for `packages/git`, Waffle's local Git commands.

## Idea: `status` with `core.ignoreCase` false on a case-insensitive filesystem

Recorded 2026-12-05.

On an ext4 casefold or other case-insensitive directory, `git init` and `git clone` set `core.ignoreCase` true. If a user sets it to false there and renames `N` to `n`, native `status` shows ` M N` and `?? n`. Native lstats the index entry `N` by name, and the filesystem finds `n`. Waffle's work-tree walker lists only the stored `n`, so it shows ` D N` and `?? n`, and `stash push` saves a stash where native reports `No local changes to save`. The stash's commits already match native's, because `stash push` lstats each path the walk lists as gone by its own name (`docs/bun-patches.md`, isomorphic-git source patch).

Matching `status` would take an `lstat` of every index entry missing from a directory's listing, on every walk, not only with `core.ignoreCase`. That puts a cost on the walker every status, add and stash pays.

Open question: what does that cost on the mixed-layout status benchmark that #973 used? Measure it the way #973 did, with paired runs against main, CPU time and instruction counts. Then decide whether a misconfiguration that Git itself never creates is worth that cost.
