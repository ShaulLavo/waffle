---
"@waffle-os/git": patch
---

`git branch -d` and `-D` now always delete the branch `refs/heads/<name>`, as native Git does. A tag with the branch's name no longer stands in for the branch in the merge check, which let `branch -d` delete an unmerged branch. `branch -D refs/heads/x` deletes the branch named `refs/heads/x` instead of the branch `x`.
