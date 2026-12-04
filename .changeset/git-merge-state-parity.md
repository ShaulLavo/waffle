---
"@waffle-os/git": patch
---

`merge`, `checkout`, `switch` and `stash` now treat an unfinished merge as native Git does. `--ff`, `--no-ff` and `--ff-only` combine with the last one winning, and `merge --quit` forgets a merge. `merge` also refuses a dangling `MERGE_HEAD` link and a cherry-pick in progress. With a resolved merge, `checkout` and `stash push` succeed and end the merge; `switch` refuses while a merge, cherry-pick or revert is in progress. Unmerged entries are reported with native's messages and exit codes.
