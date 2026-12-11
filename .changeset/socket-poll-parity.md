---
"@waffle-os/runtime": patch
---

Sockets report the poll state Linux's `tcp_poll`, `unix_poll` and `datagram_poll` report. Each event carries the socket's whole state, so a write subscription sees `IN` and `HUP` too:

- a TCP socket that shut only its writes stays writable and is not hung up, and a Unix stream socket stays writable only while its send buffer has room;
- `SHUT_RD` followed by `SHUT_WR` hangs up without the peer's FIN;
- a reset or a pending error reports `IN | OUT | ERR | HUP`, and `IN | OUT | HUP` once `SO_ERROR` is read;
- a fresh or unconnected socket, neither connecting nor listening, reports `OUT | HUP`, and `IN | OUT | HUP` after a refused connect;
- a Unix stream socket whose peer closed reports `IN | OUT | HUP`, and `IN | OUT | ERR | HUP` with `ECONNRESET` pending when the peer closed with bytes unread;
- a datagram socket with a pending error reports `OUT | ERR`, not `IN`.
