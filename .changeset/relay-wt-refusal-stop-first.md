---
"@waffle-os/relay": patch
---

A WebTransport open refusal now stops the client's direction (STOP_SENDING code 1) before it sends the error reply and FIN. When a busy Chromium tab handled the stop after the FIN, the browser reported a code-less "aborted by the remote server" on the writable instead of code 1.
