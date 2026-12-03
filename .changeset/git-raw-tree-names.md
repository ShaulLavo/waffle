---
"@waffle-os/git": patch
---

Git no longer changes file names that are not valid UTF-8 when it reads them from an existing repository. A tree or index written by native Git can name a file with raw bytes such as `0xff`. `checkout` used to write that file as `�` and report a clean worktree, and `status` and `commit` stored the name as the bytes `ef bf bd`. Now `add`, `commit`, `status`, `diff`, `checkout`, `switch`, `merge` and `stash` check the index and every tree they will read first. If one holds such a name, the command exits 128 without touching the worktree, index, objects or refs, and prints the path from the repository root with each raw byte shown as `\xNN`. Names that are valid UTF-8, including a literal `�` and a leading U+FEFF, check out and commit with their exact bytes. `merge` no longer creates a local branch from a remote-tracking one of the same name; like native Git, it reports that the name is not something it can merge.
