---
"@waffle-os/runtime": patch
---

Report the host's available CPU count in `/proc/cpuinfo` and `/proc/stat`. Commands linked with the Waffle libc profile now read the same CPU count and kernel release as procfs through `sysconf` and `uname`.

Pin both Waffle libc sysroots to `waffle-v0.4.14`. Polling a descriptor without read or write interest now reports hangups and errors. Empty `writev` calls on writable sockets return zero without raising `SIGPIPE`.
