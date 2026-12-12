---
"@waffle-os/runtime": patch
---

Shared network hosts now reserve one 12-byte reply cell at startup. Repeated writes and readiness checks no longer exhaust a guest's control grant. A loopback TCP accept can succeed with just four bytes left for the connection's read count.
