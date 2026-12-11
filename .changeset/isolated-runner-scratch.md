---
"@waffle-os/runtime": patch
---

`testing/browser-tmpdir.ts` exports `checkBrowserTmpdir`, the browser `TMPDIR` length check `BrowserRunnerLifecycle` applies, so other runners that make a browser `TMPDIR` under a root reject an over-long one with the same message and budget.
