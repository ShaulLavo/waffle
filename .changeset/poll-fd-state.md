---
"@waffle-os/runtime": patch
---

`poll_oneoff` takes an `FD_STATE` subscription (tag 3), which watches a descriptor with no direction, as Linux's `poll` watches a `pollfd` whose events are 0. It fires only on `ERR`, `HUP` or `NVAL`, so a muted socket with unread bytes does not wake it.
