---
"@waffle-os/relay": patch
---

The relay's browser client now closes a WebTransport session only after each of its streams' aborts has reached the stream. It used to abort the streams and close the transport in the same turn. A stream with a write in flight defers its abort until that write settles, so the abort could arrive after the transport closed, an order Chromium does not handle (seen through 156). This covers sessions that are still opening a stream too. No timer skips the wait. A connector keeps at most one retired transport waiting this way: a new session waits for it within its probe deadline. If it can't, only that attempt falls back to WebSocket (or fails without it), and later connects try WebTransport again. `close()` and `revoke()` still settle on their usual cleanup deadline and report a transport left open as unsettled cleanup. A transport whose `close()` throws still makes `close()` reject.
