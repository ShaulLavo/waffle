---
"@waffle-os/runtime": patch
---

Preview 1 socket writes now report `NOMEM` when the control grant is exhausted and preserve bytes already sent. A failed readiness check reports the error on its poll event. A refused loopback TCP connect or accept allocation leaves the grant unchanged, even across retries.
