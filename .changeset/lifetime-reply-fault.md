---
"@waffle-os/runtime": patch
---

The process owner now faults when the page cannot receive a worker lifetime reply, as it does for every other failed page post, instead of leaving the failure as an unhandled rejection.
