---
"@waffle-os/runtime": patch
---

Page filesystem methods now keep every file name exactly. A name that starts with U+FEFF, or holds bytes that are not valid UTF-8, used to lose that detail on its way to the page, so `link` and `﻿link` (or raw `0xff` and a literal `�`) showed up under one key in `lookup()` and `listFiles()`, and a lookup of that key could return the other file. Invalid bytes now appear as escapes `\uDC80` to `\uDCFF`, the same spelling the WASI layer uses, and any listed name can be passed back to `lookup()`, `readFile()`, `move()` or `remove()`. Recursive `remove()` of a directory holding such a name no longer fails. Ordinary UTF-8 names are unchanged.
