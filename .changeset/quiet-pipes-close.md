---
"@waffle-os/runtime": patch
---

Finish an in-flight pipe slot reservation before stopping its Worker so surviving writers receive the hangup when the last reader exits.
