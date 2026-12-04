---
"@waffle-os/runtime": patch
---

The browser runner checks for the bundled Firefox executable before starting a non-persistent launch. A missing installation now reports the install command without leaving a temporary profile in the caller's directory.
