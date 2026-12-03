---
"@waffle-os/runtime": patch
---

Breaking pipe-layout change: the host and every bundled worker must use the same `@waffle-os/runtime` version. The pipe header grows from 40 to 48 bytes and now carries a layout version at byte 44. Attaching a pipe buffer from another layout, or one with too few bytes, throws an error that names both layouts. Runtime builds before this one cannot detect a newer buffer and may misread it, for example as a hung-up pipe, so bump the host and any prebundled worker together.

Coordinated pin bumps: bash-web (bump, rebuild and publish its prebundled `./worker`), then bun-wasm (Waffle and bash-web together), and sprockt (move both runtime pins, `@waffle-os/runtime` and the `waffle` alias, together and rebuild the bash-web and Bun workers it bundles from source).

Relay pipes no longer report bytes twice. The relay brackets every move of bytes between a writer ring, its staged chunk and a delivery ring with a generation word. A reader whose readiness scan finds a move in progress waits on that word until the move ends, then scans again, so every scan returns a consistent count. If the supervisor dies inside a move, disposing the pipe releases a waiting reader with the closed endpoint's readiness. A reader that drained its delivery and polls for EOF now waits for hangup instead of seeing POLLIN with nothing to read, and a zero-timeout poll that overlaps a delivery still reports the bytes a read returns.
