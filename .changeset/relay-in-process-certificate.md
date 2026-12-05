---
"@waffle-os/relay": patch
---

The native relay creates its rotating WebTransport certificate in process with WebCrypto. It no longer runs `openssl` or writes certificate scratch files, so OpenSSL and `WAFFLE_RELAY_TMPDIR` are no longer needed at runtime.
