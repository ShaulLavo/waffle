# Waffle git-wasi

Unmodified upstream Git 2.56.0 (`NO_PTHREADS`) and `zlib` 1.4 built as a WASI guest on Waffle's Phase 1 C fork-to-exec profile.

```ts
import { gitWasi } from "@waffle-os/git-wasi";
await runtime.programs.onDemand(gitWasi.pick("git"));
```

`/usr/bin/git` and `/bin/git` share one lazy program installed with executable mode (`0o755`). Local Git operations — including hooks, direct `!` aliases, editors, textconv, PTY pagers, foreground auto-maintenance, merge, stash, rebase, worktrees, repack, archive, and bundle — run unmodified against Waffle's `fork()` / `execve()` / pipe / signal / PTY kernel primitives.

See [build recipe](build-recipe.json) and [pinned provenance](sources.lock.json).
