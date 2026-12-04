---
"@waffle-os/git": patch
---

`merge`, `commit`, `checkout`, `switch` and `stash` now treat an unfinished merge, cherry-pick or revert as native Git does, with native's messages. `--ff`, `--no-ff` and `--ff-only` combine with the last one winning, and `merge --quit` forgets a merge. A conflicted merge records the same state files as native Git, `merge --abort` restores an autostash, and `commit` ends a cherry-pick it concludes. On a Waffle filesystem, a symbolic link in the Git directory is seen and removed as native Git does.
