---
"@waffle-os/relay": patch
---

A WebTransport open refusal keeps sending its reply and FIN before it stops the client's direction. Firefox before 160 discards a stream's unread input when STOP_SENDING arrives, so a stop sent first turned every refused connect into ECONNRESET there.
