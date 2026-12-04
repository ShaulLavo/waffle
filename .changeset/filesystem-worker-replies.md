---
"@waffle-os/runtime": patch
---

Large directory lookups and recursive file listings now arrive in smaller messages and still return the complete listing. If the filesystem worker cannot send a reply, the request rejects with an error.
