---
"@waffle-os/runtime": patch
---

`/proc` reports estimated active time per process and CPU, time spent by reaped children, idle time and load averages. Waffle uses wall time outside synchronous waits. Separate system time is unavailable and reads as zero.
