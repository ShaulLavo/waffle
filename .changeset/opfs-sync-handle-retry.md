---
"@waffle-os/runtime": patch
---

Reopening a workspace right after another tab closes it no longer fails on WebKit: opening an OPFS file's sync handle now retries for about a second when the browser reports the file as still locked. A foreign IndexedDB database that shares a workspace's name is no longer refused as legacy Waffle storage; only databases carrying Waffle's ownership or format marker are.
