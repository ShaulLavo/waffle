---
"@waffle-os/runtime": patch
---

Disposing a runtime immediately after a threaded command exits now gives pending Worker exit reports time to arrive before finalizing shared memory charges. A missing or failed exit report still keeps the backing charged.
