---
"@waffle-os/git": patch
---

`git add -u` stages only paths the index has, so a file removed with `git rm --cached` stays untracked, and an operand no index entry matches exits 128 before anything is staged. Ignore rules are checked as native Git checks them, directory by directory with the deepest `.gitignore` first: a file under an ignored directory stays ignored even when a deeper `.gitignore` negates the file, while a deeper `.gitignore` can re-include the directory itself. `add` lists the ignored directory above an operand, stages the rest and exits 1, as native Git does.
