---
"@waffle-os/runtime": patch
---

Treat unavailable OPFS root errors (`UnknownError`, `SecurityError`, `NotAllowedError`, `NotSupportedError` from `navigator.storage.getDirectory()`) as absent during idle workspace inspection so `deleteWorkspace` and `openIdleWorkspace(..., { writable: true, create: "new" })` succeed in ephemeral WebKit and private browsing contexts.
