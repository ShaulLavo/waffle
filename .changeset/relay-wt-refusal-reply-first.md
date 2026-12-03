---
"@waffle-os/relay": patch
---

A WebTransport open refusal keeps sending its reply and FIN before it stops the client's direction. Firefox before 160 discards a stream's unread input when STOP_SENDING arrives, so a stop sent first turned every refused connect into ECONNRESET there. A refusal in progress now also disarms the header and connect deadlines: a deadline can no longer reset the stream mid-reply or start a second reply, and a failed reply or an expired cleanup budget still ends with the stop. The admission is released when cleanup completes within its budget.
