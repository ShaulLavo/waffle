---
"@waffle-os/git": patch
---

`git add -u` stages only paths the index has, so a file removed with `git rm --cached` stays untracked, and an operand no index entry matches exits 128 before anything is staged. A file under an ignored directory stays ignored even when a deeper `.gitignore` negates it. `add` lists the ignored directory above an operand, stages the rest and exits 1, as native Git does.
