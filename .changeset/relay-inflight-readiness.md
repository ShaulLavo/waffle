---
"@waffle-os/runtime": patch
---

Stop relay pipes reporting bytes twice. The relay brackets every move of bytes between a writer ring, its staged chunk and a delivery ring with a generation word, and a reader's readiness scan retries while one is in progress. A reader that drained its delivery and polls for EOF now waits for hangup instead of seeing POLLIN with nothing to read. The pipe header grows from 40 to 48 bytes.
