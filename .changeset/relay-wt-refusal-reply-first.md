---
"@waffle-os/relay": patch
---

The relay reference now documents the WebTransport open-refusal order the server already uses: the complete open-error reply, a transport FIN, then STOP_SENDING(1), with no logical FIN frame. The stop never goes first, because Firefox before 160 discards a stream's unread input, the reply included, when STOP_SENDING arrives.
