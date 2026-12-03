---
"@waffle-os/runtime": patch
---

Preparing from source no longer hangs for five minutes when the registry stops sending the pinned network translator: the stalled download is dropped after about ten seconds and retried. An explicit `BUN_CONFIG_HTTP_IDLE_TIMEOUT` still applies.
