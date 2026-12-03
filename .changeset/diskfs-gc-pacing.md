---
"@waffle-os/runtime": patch
---

diskfs now reclaims space automatically. A writable volume collects garbage once its storage has grown past the live data by a share of that data. It collects during quiet periods, or immediately when writes never pause, so workspace storage follows what the workspace holds instead of growing with every byte ever written.
