---
"@waffle-os/git": patch
---

`git add` stages every path in one index write instead of one write per path, so `add -A` of 2,000 files no longer takes quadratic time. A file `add` cannot read now leaves the index unchanged, as native Git does, instead of staging the paths before it.
