---
"@waffle-os/git": patch
---

`git add d/x` after the tracked file `d` became a directory now removes `d` from the index, as native Git does. Waffle kept both entries, so its `commit` reported nothing to commit and native Git refused to build a tree from the index.

The library `stash` apply takes `index.lock` before it reads the stash, holds it across its passes, and applies every index change in memory before it writes any file, so a refused change, or a lock another Git command holds, leaves the work tree and index as they were.
