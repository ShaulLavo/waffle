---
"@waffle-os/runtime": patch
---

A process fence or owned-job cleanup that throws partway now still awaits every part it had already started, so an earlier part's failure is observed instead of surfacing as an unhandled rejection. The process broker reports each failure to `onError` once, even when suspension and retirement both observe it.
