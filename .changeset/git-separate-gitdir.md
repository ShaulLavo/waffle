---
"@waffle-os/git": patch
---

Git commands now work in a repository whose `.git` is a file pointing at the metadata directory, as `git init --separate-git-dir` creates. `checkout`, `switch`, `merge` and `stash` used to fail with `ENOTDIR` on `.git/MERGE_HEAD`; every command now reads and writes the directory the file names, relative paths included. A linked worktree made by `git worktree add` exits 129 with "linked worktrees are unsupported" instead of showing an empty repository. A tree or index path inside the metadata directory, or with a `.git` component, now makes `checkout`, `merge`, `stash` and the other commands exit 128 with `invalid path` before they write, so a branch can no longer overwrite the live config. A gitfile that points at the work tree itself is refused.
