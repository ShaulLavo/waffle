---
"@waffle-os/runtime": patch
---

The browser process broker now reports each failed process fence to `onError` once during suspension, including when the supervisor is still loading or the process owner has failed. Disposal still rejects with the failure.
