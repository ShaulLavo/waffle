---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

Adopt host interface 4 and the scoped runtime exports. Waffle supplies browser workers by
default and provides a Vite plugin for worker bundling and cross-origin isolation. Applications
can use rooted filesystem operations, durable save receipts, rooted watches, idle workspace
recovery, and runtime-owned listener snapshots.
