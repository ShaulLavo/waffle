---
"@waffle-os/runtime": patch
---

A DNS lookup error that carries no message now reports "Lookup failed" instead of "[object Object]", and a prepared-program receipt with a non-string fork profile names its type in the refusal.

A Unix socket bind or connect reply from the filesystem Worker is now validated: an errno of zero, a negative or fractional errno, or a non-integer inode fails the call instead of reporting success.
