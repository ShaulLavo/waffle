---
"@waffle-os/git": patch
---

Git now writes `.git/index` through `.git/index.lock`, as native Git does. `add`, `commit`, `checkout`, `switch`, `merge`, `merge --abort`, `stash push`, `stash apply` and `stash pop` take the lock before they read the index. If another Git command holds it, they exit 128 with `Unable to create '<repository>/.git/index.lock': File exists.` and change nothing; before, they wrote the index in place and could overwrite the other command's write. A write that finds the index changed since it was read fails instead of overwriting it, and the stat refresh in `status`, `diff` and checkout skips its write when the lock is held or the index changed. An up-to-date `merge` no longer refuses a dirty worktree, as in native Git.
