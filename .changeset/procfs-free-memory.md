---
"@waffle-os/runtime": patch
---

On bounded runtimes, `/proc/meminfo` now subtracts live page reservations when reporting `MemFree` and `MemAvailable`. Unbounded runtimes still report 4 GiB for both fields.
