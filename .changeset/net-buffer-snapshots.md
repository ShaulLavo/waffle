---
"@waffle-os/runtime": patch
---

File replacements and writes to standalone preview listeners now copy the submitted bytes before queueing them. Reusing a Node Buffer immediately after a call no longer changes the data delivered to the guest.
