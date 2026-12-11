---
"@waffle-os/runtime": patch
---

After a Preview 1 program starts its first secondary thread, Waffle can keep one unused Worker ready for its next thread. That Worker loads runtime code without mapping guest memory. It stops when the last participating process exits or the runtime is disposed.
