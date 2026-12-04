---
"@waffle-os/runtime": patch
---

Attached iOS Safari sessions allow 60 seconds for WebDriverIO requests so the first navigation can complete after a cold boot. Set `native.connectionRetryTimeout` in the framework host options to override the timeout in milliseconds. The retry count stays at zero.
