---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

The host interface is now 8, because this runtime loads only programs prepared by `wafflify` revision 3. Program families staged against it carry revision-3 receipts and declare `waffleHostInterface` 8, so a family built for an earlier runtime is refused at install, before its revision-1 receipts would fail to load.
