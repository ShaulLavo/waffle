---
"@waffle-os/relay": patch
---

`close()` on a relay with WebTransport no longer fails when it lands as a certificate rotation finishes, and a rejected `close()` can be called again instead of returning the same failure forever.
