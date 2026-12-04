---
"@waffle-os/git": patch
---

A repository nested in the work tree is one untracked entry, `sub/`, as in native Git. `status` lists it without its files, `add` stages it as a gitlink with native's embedded-repository warning, and `stash push -u` no longer saves its files into the outer stash and deletes them.
