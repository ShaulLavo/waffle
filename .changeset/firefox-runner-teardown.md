---
"@waffle-os/runtime": patch
---

The Playwright page runner now waits for pending browser launches before removing their profiles, including when a Firefox test times out or is interrupted. Playwright artifacts are also removed with the runner's scratch directory.
