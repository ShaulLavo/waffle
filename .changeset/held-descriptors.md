---
"@waffle-os/runtime": patch
---

When a thread closes or replaces a descriptor during a Preview 1 or `runtime_fs` call, the call keeps using the file or directory it acquired. An exclusive create can finish after its directory number changes, and a blocked pipe read can still receive bytes from the original pipe.
