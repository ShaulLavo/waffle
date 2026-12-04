---
"@waffle-os/git": patch
---

`checkout`, `switch`, `merge` and `rev-parse` now find refs the way native Git does. `merge` accepts `HEAD~1`, `<name>^2`, a unique object ID prefix, a remote's bare name such as `origin`, and a branch whose name is also a directory under `refs/tags`. `checkout` and `switch` turn a name that only one configured remote has into a local branch that tracks it, and `checkout HEAD` no longer detaches HEAD or refuses local changes. `checkout -b` and `switch -c` refuse a start point that names both a tag and a branch, exit 128 for a start point that is not a commit, and start from the branch when its name is also an object ID. A dangling symbolic ref no longer counts as a match, and a ref at the top of `.git`, such as `ORIG_HEAD`, resolves.
