---
"@waffle-os/git": patch
---

`merge` over an unfinished merge now exits 128 with native Git's message, as native does, instead of exit 1 (or 129 with no argument). Unmerged index entries are reported first ("Merging is not possible because you have unmerged files."), then a present `MERGE_HEAD` ("You have not concluded your merge (MERGE_HEAD exists)."). `merge --abort` with no merge in progress prints native's "There is no merge to abort (MERGE_HEAD missing)."
