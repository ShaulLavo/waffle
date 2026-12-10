---
"@waffle-os/relay": patch
---

`resolve` works from a browser page: it called the page's `fetch` as a method of an internal object, which browsers reject with "Illegal invocation", so every DNS exchange failed with `ENETUNREACH`.
