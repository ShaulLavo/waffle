---
"@waffle-os/git": patch
---

`git log --format` and `--oneline` print subjects as native Git does. A subject containing `$&`, `$$` or another replacement pattern is printed as written, and `%s` joins the first paragraph's lines with spaces, without their trailing whitespace. `%h` is the shortest unique abbreviation of at least 7 characters. Formats may combine `%H`, `%h`, `%s`, `%n` and `%%`, as `format:` (entries separated by newlines), `tformat:`, or bare text. Any other placeholder is refused with exit 129.
