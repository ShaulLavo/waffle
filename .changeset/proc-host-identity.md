---
"@waffle-os/runtime": patch
---

Report the host's available CPU count in `/proc/cpuinfo`, `/proc/stat` and Waffle libc's `sysconf`. The kernel now supplies the release for both `uname -r` and `/proc/sys/kernel/osrelease`.
