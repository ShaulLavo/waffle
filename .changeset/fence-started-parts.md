---
"@waffle-os/runtime": patch
---

A process fence, thread fence, owned-job cleanup or external launch handle that throws partway now keeps every part it had already started joined, so an earlier part's failure is observed instead of surfacing as an unhandled rejection.
