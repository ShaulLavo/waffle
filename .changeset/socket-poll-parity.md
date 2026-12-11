---
"@waffle-os/runtime": patch
---

Sockets report the poll state Linux's `tcp_poll`, `unix_poll` and `datagram_poll` report. Each event carries the socket's whole state, so a write subscription sees `IN` and `HUP` too:

- a socket that shut only its writes stays writable and is not hung up;
- `SHUT_RD` followed by `SHUT_WR` hangs up without the peer's FIN;
- a reset or a pending error reports `IN | OUT | ERR | HUP`, and `IN | OUT | HUP` once `SO_ERROR` is read;
- a socket that is not connected reports `OUT | HUP`, and `IN | OUT | HUP` after a refused connect;
- a Unix stream socket whose peer closed reports `IN | OUT | HUP`.
