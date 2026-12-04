---
"@waffle-os/git": patch
---

Git reads refs as native Git does in four more cases. A packed branch whose name ends in U+2029 no longer replaces the branch named without it, so `checkout zz` installs `zz`'s own tree. `FETCH_HEAD` with its tab-separated metadata, a NUL after an object ID or a symbolic target, and an uppercase loose object ID now resolve in `checkout`, `switch`, `merge` and `rev-parse`. A chain of symbolic refs stops after five reads, as native's does. When several remotes have a branch, `checkout.defaultRemote` picks the one to track. A packed ref name that is not valid UTF-8 now exits 128 with `EILSEQ` before any write, as a loose one does, instead of being rewritten with U+FFFD when another packed branch is deleted.
