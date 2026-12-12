---
"@waffle-os/runtime": patch
---

Prevent duplicate pipe bytes when a host registers two readers while a writer is already open and the relay starts delivering data.
