---
"@waffle-os/runtime": patch
---

A process fence or owned-job cleanup that throws partway now still awaits every part it had already started, so an earlier part's failure is observed instead of surfacing as an unhandled rejection. When the broker suspends, a process the supervisor retires reports a failed fence once, through its retirement, instead of a second time from suspension.
