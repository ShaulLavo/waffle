---
"@waffle-os/runtime": patch
---

Worker processes now finish correctly when their parent reaps and collects them mid-exit. `WorkerProcessClient.finish`, `exit` and `defaultSignal` share one completion path that returns the exit this incarnation selected instead of throwing "process incarnation was collected", and never adopts a successor's exit from a recycled slot.
