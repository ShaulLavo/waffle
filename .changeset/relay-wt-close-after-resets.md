---
"@waffle-os/relay": patch
---

The relay's browser client no longer crashes the Chromium tab when it closes a WebTransport session. The session used to abort its streams and close the transport in the same turn. When a stream had a write in flight, Chromium ran the stream's abort after the session had closed and the renderer crashed (Chromium 156; Chromium `main` is affected too). The session, including one still opening a stream, now closes the transport only after each stream's abort has reached the browser's stream. No timer skips that wait. `close()` and `revoke()` still settle on their usual cleanup deadline and report a transport left open as unsettled cleanup. A transport whose `close()` throws still makes `close()` reject.
