---
"@waffle-os/runtime": patch
---

Allow `scope: "indexeddb"` on `openIdleWorkspace` and `deleteWorkspace` so IndexedDB-only fast-mode callers work cleanly in browser contexts without OPFS (such as WebKitGTK / Safari Private Browsing).
