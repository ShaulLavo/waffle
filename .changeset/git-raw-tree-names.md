---
"@waffle-os/git": patch
---

Git no longer rewrites file names that are not valid UTF-8 when it reads them from an existing repository. A tree or index written by native Git can name a file with raw bytes such as `0xff`; `checkout` used to write that file as `�` and report a clean worktree, and `status` and `commit` changed the stored name to the bytes `ef bf bd`. Any command that reads such a name now exits 128 before changing the worktree, index or refs, and prints the path from the repository root with each raw byte shown as `\xNN`. Names that are valid UTF-8, including a literal `�` and a leading U+FEFF, check out and commit with their exact bytes.
