---
"@waffle-os/runtime": patch
---

An open `/proc` file keeps one render, as Linux's `seq_file` does: a read at offset 0 renders the
whole file and later reads of that open file serve the same bytes, so a reader that takes a file a
byte at a time sees one state of the process. Duplicated and inherited descriptors share the render.
