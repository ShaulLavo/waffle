---
"@waffle-os/runtime": patch
---

Spawning is fast again in Safari and other WebKit browsers. A guest now writes its spawn request into its own shared request area and rings the process owner's doorbell, instead of sending a message. On iPhone 17 Pro simulator Safari, a spawn without inherited descriptors takes about 0.8 ms, against 0.7 ms before the process-owner Worker. On Linux x86-64 WebKit, the message-based request had added about 2.4 ms to each spawn.
