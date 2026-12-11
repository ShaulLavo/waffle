---
"@waffle-os/runtime": patch
---

`stat` and `fstat` of a devfs device such as `/dev/null`, `/dev/zero` or `/dev/urandom`, and its entry in a `/dev` listing, now report a character device (`S_IFCHR`, `DT_CHR`), as on Linux, instead of a regular file.
