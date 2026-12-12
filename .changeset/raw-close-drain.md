---
"@waffle-os/runtime": patch
---

Closing a raw preview connection now sends queued bytes in order before EOF, even when the server has to read more data before the last write can finish. Disposing the client still interrupts a blocked write.
