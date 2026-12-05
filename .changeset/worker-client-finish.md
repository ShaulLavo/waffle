---
"@waffle-os/runtime": patch
---

Worker processes now finish correctly when their parent reaps and collects them mid-exit. `WorkerProcessClient.exit` takes a typed `{ kind: "exited" | "signaled", code }` request, validates it, and returns the outcome that won. It shares one completion path with `defaultSignal`. While the incarnation's observation is live, a collected process returns its selected outcome instead of throwing "process incarnation was collected". It never adopts a successor's exit from a recycled slot. The `revokeProcess` hook again receives the client's own transport, adapter data included, and a hook failure no longer suppresses the exit notice.
