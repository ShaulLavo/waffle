---
"@waffle-os/runtime": patch
---

Stop relay pipes reporting phantom readable bytes. The relay now lowers its in-flight count before it publishes a delivery, so a reader that drains the delivery at once and polls for EOF waits for hangup instead of seeing POLLIN with nothing to read.
