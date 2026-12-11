---
"@waffle-os/runtime": patch
---

A runtime's service Workers now come from one place: the source in `workers`, or else the browser's default entry. On a host without a browser `Worker`, such as Node, a missing source fails with a `TypeError` that names the `workers` key to set and points at `nodeWorkers()`, instead of a `ReferenceError` from deep inside startup.
