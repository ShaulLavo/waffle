---
"@waffle-os/runtime": patch
---

A guest can request a null handle for a closed standard descriptor without a filesystem preopen. Existing input, output and error bindings stay intact.
