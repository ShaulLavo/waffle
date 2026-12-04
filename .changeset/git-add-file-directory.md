---
"@waffle-os/git": patch
---

`git add d/x` after the tracked file `d` became a directory now removes `d` from the index, as native Git does. Waffle kept both entries, so its `commit` reported nothing to commit and native Git refused to build a tree from the index.

The library `stash` apply takes `index.lock` before it reads the stash, holds it across its passes, and applies every index change in memory and checks every pass's work-tree obstructions before it writes any file, so a refused change, a directory where a later pass writes a file, or a lock another Git command holds, leaves the work tree and index as they were. It applies a tracked change even when the work tree's ignore rules match the path, as native Git does. Library `cherryPick` takes `index.lock` before it moves the branch, so a held lock leaves HEAD, the index and the work tree unchanged.
