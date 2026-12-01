---
"@waffle-os/runtime": patch
---

Surface `appliedVersion` on `writeFileDurable` checkpoint failure (keeping `OWNER_LOST` `undefined`), expose stable `nodeId` on `RootedPathStat`, add `requireDir` and `noCreateInSymlink` guards on workspace-rooted mutations, and allow confined absolute symlink targets across all rooted operations including both sides of `move`.
