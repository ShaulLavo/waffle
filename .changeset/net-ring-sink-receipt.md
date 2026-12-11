---
"@waffle-os/runtime": patch
---

A host connection to a guest listener now ends and reports the error when its sink's `data()` receipt rejects, instead of leaving an unhandled rejection.
