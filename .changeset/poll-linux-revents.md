---
"@waffle-os/runtime": patch
---

poll and select report the exact Linux revents: the kernel marks each descriptor event with its poll state (IN, OUT, ERR, HUP, NVAL), so a pty master whose slave closed reports POLLHUP (with POLLIN while data remains), a slave whose master closed reports POLLERR|POLLHUP, a pipe writer with no reader reports POLLOUT|POLLERR, and a pty master is writable before its slave opens.
