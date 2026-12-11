---
"@waffle-os/runtime": patch
---

Loopback TCP resets a peer as Linux does. A close that leaves received bytes unread, or lingers zero seconds, resets the peer in place of its FIN: the peer polls `IN | OUT | ERR | HUP` and reads `ECONNRESET` once, then end of file. If the peer's FIN had arrived, its reads end at end of file and `EPIPE` waits in `SO_ERROR` and for the next send. A connection already shut both ways ignores the reset. A write to a peer that closed cleanly succeeds and draws the reset. A closing listener, TCP or Unix, resets the connections it never accepted, which read `ECONNRESET` instead of end of file.

Sends after a reset follow Linux too. A TCP send reports the pending error once, then fails with `EPIPE` and raises `SIGPIPE` unless `MSG_NOSIGNAL` is set; it used to keep returning `ECONNRESET` with no signal. A Unix stream send fails with `EPIPE` and leaves `ECONNRESET` for the read, where it used to return `ECONNRESET`.
