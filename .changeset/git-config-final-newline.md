---
"@waffle-os/git": patch
---

Deleting a branch whose config section ends `.git/config`, or checking out a guessed tracking branch, keeps the file's final newline, and a new section no longer follows a blank line, as in native Git. An unchanged last line without a final newline keeps its bytes. A new config variable goes after the last one in its section, as native Git adds it.
