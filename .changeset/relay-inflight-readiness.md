---
"@waffle-os/runtime": patch
---

Breaking pipe-layout change: the host and every bundled worker must use the same `@waffle-os/runtime` version. The pipe header grows from 40 to 48 bytes and now carries a layout version at byte 44. Attaching a pipe buffer from another layout, or one with too few bytes, throws an error that names both layouts. Runtime builds before this one cannot detect a newer buffer and may misread it, for example as a hung-up pipe, so bump the host and any prebundled worker together.

Relay pipes no longer report bytes twice. The relay brackets every move of bytes between a writer ring, its staged chunk and a delivery ring with a generation word. A reader's readiness scan retries while one is in progress and, if the relay stays busy, reports no bytes until the move's end wakes it. A reader that drained its delivery and polls for EOF now waits for hangup instead of seeing POLLIN with nothing to read.
