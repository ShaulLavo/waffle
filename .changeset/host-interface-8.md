---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

Host interface 8 requires receipts from `wafflify` revision 4. Program families staged against this runtime declare `waffleHostInterface` 8 so the installer can reject families built for an earlier runtime before loading their programs.
