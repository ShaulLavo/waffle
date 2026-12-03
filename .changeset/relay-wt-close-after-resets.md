---
"@waffle-os/relay": patch
---

The relay's browser client no longer crashes the Chromium tab when it closes a WebTransport session. The session used to abort its streams and close the transport in the same turn. When a stream had a write in flight, Chromium ran the stream's abort after the session had closed and the renderer crashed (Chromium 156; Chromium `main` is affected too). The session, including one still opening a stream, now lets each stream's abort reach the browser before it closes the transport. That wait never outlasts the current task, so cleanup deadlines are unchanged, and a transport whose `close()` throws still makes `close()` reject.
