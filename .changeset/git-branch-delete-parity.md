---
"@waffle-os/git": patch
---

`git branch -d` checks a branch against its upstream when one is configured, and against HEAD otherwise, and warns as native Git does when the two disagree. A branch HEAD reaches through a symbolic branch counts as checked out. Deleting a branch prints `Deleted branch <name> (was <abbrev>).`, and refusals print native's errors and hints. The merge check stops at the shallow boundary, a negative fetch refspec can exclude the upstream, the abbreviation honours `core.abbrev` and skips an unreadable pack index, and the hints honour `GIT_ADVICE`.
