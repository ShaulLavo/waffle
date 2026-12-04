---
"@waffle-os/git": patch
---

The `git` program no longer misreads a file name that is not valid UTF-8. It read directory entries through `node:fs`, which turns each raw byte into `�`, so `git add -A` failed with `ENOENT` on a file named `a\xff`, and with a real `a�` beside it silently staged only that file. Now `add`, `status` and every other command that scans the worktree exit 128 and print the path with each raw byte shown as `\xNN`, matching the in-page API.
