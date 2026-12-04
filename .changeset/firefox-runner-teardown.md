---
"@waffle-os/runtime": patch
---

The Playwright page runner waits for pending launches and removes browser profiles and artifacts after shutdown is confirmed. If a launch hangs or the runner cannot confirm process exit within the cleanup deadline, it reports unconfirmed cleanup and retains the scratch directory for the supervisor.
