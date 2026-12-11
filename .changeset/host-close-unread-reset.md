---
"@waffle-os/runtime": patch
---

A loopback TCP connection owned through the network helper, as a Preview 1 guest's is, now resets its peer when it closes with received bytes the guest never read, as Linux's `tcp_close` does. The guest's reads are counted in memory shared with the helper, so bytes dropped after a read shutdown count as unread, and disposing the helper, as a worker exit does, closes its connections the same way even when the guest's last read was never acknowledged. The peer reads `ECONNRESET` where it used to read end of file. A reset on an established host connection is now reported once, to the next read or write, after which reads end and writes fail `EPIPE`; it used to fail every later call with `ECONNRESET`. A preview request whose server resets the connection now fails with "the server reset the connection" instead of never finishing, including while the consumer holds the body's credit.
