---
"@waffle-os/runtime": patch
---

A child whose controller `quiesce()` throws synchronously now fails broker disposal with that error once, instead of aborting the quiesce loop and leaving other fences rejected unobserved.
