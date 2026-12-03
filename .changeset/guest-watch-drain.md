---
"@waffle-os/runtime": patch
---

A program with many filesystem watches open, such as a dev server watching a large project, now collects changes with one kernel call per saved file instead of one call per open watch. With 1,500 directory watches and three saved files, `watch_next` used to make 1,500 kernel calls; it now makes one.
