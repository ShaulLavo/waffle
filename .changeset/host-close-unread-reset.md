---
"@waffle-os/runtime": patch
---

A loopback TCP connection owned through the network helper, as a Preview 1 guest's is, now resets its peer when it closes with received bytes the guest never read, as Linux's `tcp_close` does. The peer reads `ECONNRESET` where it used to read end of file. A preview request whose server resets the connection now fails with "the server reset the connection" instead of never finishing.
