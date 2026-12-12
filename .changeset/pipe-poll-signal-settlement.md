---
"@waffle-os/runtime": patch
---

Operation diagnostics now report a pipe wait as cancelled when a fatal signal ends the process between a wake and the next readiness check. Previously, the same signal could appear as a poll failure depending on when it arrived.
