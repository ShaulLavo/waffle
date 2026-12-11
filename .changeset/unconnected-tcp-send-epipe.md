---
"@waffle-os/runtime": patch
---

A send or write on a TCP socket that never connected, including a bound or listening one, fails with `EPIPE` and raises `SIGPIPE` unless `MSG_NOSIGNAL` is set, as on Linux. A pending error such as a refused connect's `ECONNREFUSED` is still reported first. It used to fail with `ENOTCONN`, which Unix stream sockets still report.
