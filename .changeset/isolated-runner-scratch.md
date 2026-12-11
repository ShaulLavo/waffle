---
"@waffle-os/runtime": patch
---

`testing/browser-tmpdir.ts` exports `checkBrowserTmpdir`, the browser `TMPDIR` length check `BrowserRunnerLifecycle` applies, so other runners that make a browser `TMPDIR` under a root reject an over-long one with the same message and budget. It also exports `scratchTemplate`, the `mkdtemp` template for a directory that is a browser `TMPDIR` or holds one at a given layout, with `RUNNER_TMPDIR_LAYOUT` for a runner scratch root, and `scratchParent` for a fixed parent. `SUITE_TMPDIR_LAYOUT` is the deepest layout a suite makes below its scratch root, which the browser supervisor budgets for, and `checkBrowserTmpdir` and `scratchRootMaxBytes` take a layout below the checked directory.
