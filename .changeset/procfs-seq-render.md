---
"@waffle-os/runtime": patch
---

An open `/proc` file keeps one render, like Linux's `seq_file`: a read at offset 0 renders the
whole file and later reads of that open file serve the same bytes, so a reader that takes a file a
byte at a time sees one state of the process. Unlike Linux, a seek or `pread` to any other offset
serves the kept render instead of rendering again. Duplicated and inherited descriptors share the
render.
