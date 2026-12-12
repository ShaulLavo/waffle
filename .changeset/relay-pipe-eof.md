---
"@waffle-os/runtime": patch
---

After the last writer closes and readers drain a shared pipe, reads now return EOF and poll reports a hangup without waiting for the page to run the relay again.
