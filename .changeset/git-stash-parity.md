---
"@waffle-os/git": patch
---

`git stash push` leaves the work tree as native Git does. A stashed `chmod +x` is reset, a retargeted tracked symbolic link no longer fails the push with `EEXIST` after the stash was saved, and the directories that a staged new file or `-u` leaves empty are removed. `checkout` removes directories it emptied and writes a symbolic link target that is not valid UTF-8 unchanged. `core.autocrlf input` converts CRLF on `add` and `stash`. An index with intent-to-add, skip-worktree, sparse or assume-unchanged entries now exits 128 with a message that names them, before anything is written.
