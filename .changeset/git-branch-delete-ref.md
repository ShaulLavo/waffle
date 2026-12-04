---
"@waffle-os/git": patch
---

`git branch -d` and `-D` now always delete the branch `refs/heads/<name>`, as native Git does, and nothing else. A tag with the branch's name no longer stands in for the branch in the merge check, which let `branch -d` delete an unmerged branch. `branch -D refs/heads/x` deletes the branch named `refs/heads/x` instead of the branch `x`. A missing branch is never expanded to a tag or remote-tracking ref of a similar name, and a packed branch whose name ends in U+2029, or whose record has a tab or an uppercase object ID, is deleted as native deletes it.
