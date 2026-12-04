---
"@waffle-os/git": patch
---

`git add d/x` after the tracked file `d` became a directory now removes `d` from the index, as native Git does. Waffle kept both entries, so its `commit` reported nothing to commit and native Git refused to build a tree from the index.
