---
"@waffle-os/git": patch
---

`git log --format` and `--oneline` print subjects as native Git does. A subject containing `$&`, `$$` or another replacement pattern is printed as written, and `%s` joins the first paragraph's lines with spaces, without their trailing whitespace. `%s` prints the subject's own bytes, re-encoded to UTF-8 only when the commit names another encoding, as native Git does; another `i18n.logOutputEncoding` is refused with exit 129. `%h` is the shortest unique abbreviation of at least `core.abbrev` characters (7 when unset, full with `no`), found with one read of each object directory and pack index per command. The last of `--oneline`, `--format` and `--pretty` wins. Formats may combine `%H`, `%h`, `%s`, `%n` and `%%`, as `format:` (entries separated by newlines), `tformat:`, or bare text. Any other placeholder is refused with exit 129.
