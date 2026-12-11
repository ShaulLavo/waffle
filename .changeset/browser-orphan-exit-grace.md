---
"@waffle-os/runtime": patch
---

Browser runner teardown no longer fails while a browser helper left behind by its exited leader is still exiting, for example while it writes a core dump. When the 15 s grace ends and every helper left is inside `do_exit` (or has a core dump in progress), teardown waits for them until 40 s from the start of the wait. A standalone `BrowserRunnerLifecycle` cleanup keeps that wait inside its 60 s fence, so a helper that never finishes exiting fails teardown with its own error and process listing. A helper that is not exiting still fails teardown at 15 s.
