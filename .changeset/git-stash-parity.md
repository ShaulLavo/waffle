---
"@waffle-os/git": patch
---

`git stash push` leaves the work tree as native Git does. A stashed `chmod +x` is reset, a retargeted tracked symbolic link no longer fails the push with `EEXIST` after the stash was saved, and the directories that a staged new file or `-u` leaves empty are removed. `checkout` removes directories it emptied and writes a symbolic link target that is not valid UTF-8 unchanged. Neither removes the directory the command runs in, nor fails over a directory it may not remove. `add` and `stash` convert line endings as native Git does, from `.gitattributes`, `info/attributes` and `core.autocrlf` (including `input`), and store binary and `-text` content and a byte order mark unchanged; a `core.autocrlf` or `core.fileMode` value native refuses exits 128. An index with intent-to-add, skip-worktree, sparse or assume-unchanged entries, a split index, or a version 4 index now exits 128 with a message that names it, before anything is written.
