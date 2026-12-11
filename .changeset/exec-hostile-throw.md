---
"@waffle-os/runtime": patch
---

A process service whose `exec` throws a value that cannot be inspected, such as a revoked proxy, now gives the guest `-EIO` with a spawn diagnostic instead of trapping its `runtime_proc.exec` call.
