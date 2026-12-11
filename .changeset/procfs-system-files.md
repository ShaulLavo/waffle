---
"@waffle-os/runtime": patch
---

`/proc` now has the machine-wide files `uptime`, `loadavg`, `stat`, `meminfo` and `cpuinfo`, and `sys/kernel/pid_max` and `sys/kernel/osrelease`, in Linux's layouts. Uptime, `btime` and process start times come from one kernel clock, and `meminfo` reports the page's declared shared-memory budget.
