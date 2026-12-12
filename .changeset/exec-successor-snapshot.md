---
"@waffle-os/runtime": patch
---

Exact exec now takes the descriptor table and working directory from the filesystem kernel after executable lookup. If the built-in Preview 1 launcher cannot reserve memory for the new image, exec returns an error while the caller can still run.
