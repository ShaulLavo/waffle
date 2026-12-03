---
"@waffle-os/relay": patch
---

The relay's browser client no longer crashes the Chromium tab when it closes a WebTransport session. The session used to abort its streams and close the transport in the same turn. When a stream had a write in flight, Chromium ran the stream's abort after the session had closed and the renderer crashed (Chromium 156; Chromium `main` is affected too). The session now waits up to 5 seconds for the stream resets it started to settle before it closes the transport, so the server also receives each stream's reset code before the session closes.
