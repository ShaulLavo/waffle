---
"@waffle-os/runtime": patch
---

Add `WorkerProcessClient.finish`, which selects a worker process's outcome and completes its bookkeeping even when the parent reaps and collects the incarnation mid-claim, returning the selected exit instead of throwing "process incarnation was collected".
