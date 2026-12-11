---
"@waffle-os/runtime": patch
---

A process fence that fails while the process broker suspends is reported to `onError` once. The supervisor's retirement reports it, and suspension no longer reports the same failure again.
