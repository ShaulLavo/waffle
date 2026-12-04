---
"@waffle-os/runtime": patch
---

Browser workspaces now finish a removal that a closed page left queued: the next `list()` or `create()` deletes the workspace's database in the background, skipping any workspace another owner still holds. A workspace catalog store's `listRecords()` now returns `{ records, pendingRemovals }` from one read.
