---
"@waffle-os/runtime": patch
---

When a host spawns a child with explicit descriptor bindings, an open action now closes its staged kernel target before path lookup. A different slot mapped to the same guest number stays available for later actions.
