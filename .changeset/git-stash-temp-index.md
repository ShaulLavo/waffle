---
"@waffle-os/git": patch
---

`stash push` no longer rewrites `.git/index` while it builds the stash. It used to stage the work tree into the real index, empty it for `-u`, and then write the saved bytes back, so another Git command could read an emptied or half-staged index, and a push that stopped partway could leave one behind. It now writes the stash's trees from the index entries and new blobs, as native Git does with a temporary index file, and the index changes only in the reset after the stash is saved.
