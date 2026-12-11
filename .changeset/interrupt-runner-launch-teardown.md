---
"@waffle-os/runtime": patch
---

`@waffle-os/runtime/testing/interrupt-browser-runner-control` exports `openUnlessTornDown(tornDown, open)`, which opens a closeable browser resource only while teardown has not started, and closes one that finishes opening after teardown began, so a runner interrupted between launches leaves no browser or profile behind.
