---
"@waffle-os/runtime": patch
---

Pins wasi-libc `waffle-v0.4.13`. `poll_oneoff` marks each fd event with a poll state, and that libc's `poll` and `select` read it, so pipes, FIFOs and pseudoterminals report the revents Linux reports:

- a pty master whose slave closed reports `POLLHUP`, with `POLLIN` while data remains, and stays writable;
- a slave whose master closed reports `POLLERR | POLLHUP`;
- a pipe or FIFO writer with no reader reports `POLLERR`, with `POLLOUT` while the buffer has room;
- a pty master is writable before its slave opens.

A Preview 1 host socket that received the peer's FIN is no longer hung up while it can still send, as with Linux's `tcp_poll`. Guests linked against an older sysroot keep the Preview 1 mapping, so rebuild them against `waffle-v0.4.13`.
