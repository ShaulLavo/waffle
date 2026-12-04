---
"@waffle-os/relay": patch
---

The native relay logs a WebSocket carrier that drops without a close frame as `carrier-loss` instead of `protocol`.
