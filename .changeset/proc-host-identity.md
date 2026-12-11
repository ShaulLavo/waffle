---
"@waffle-os/runtime": patch
---

Report the host's available CPU count in `/proc/cpuinfo` and `/proc/stat`. Commands linked with the Waffle libc profile now read the same CPU count and kernel release as procfs through `sysconf` and `uname`.
