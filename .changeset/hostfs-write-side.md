---
"@waffle-os/runtime": patch
---

Guests can now write to a host directory mounted with `HostDirectoryDriver` unless it was opened with `readOnly: true`. They can create, write, truncate, link, rename and remove entries, change modes and set times. The driver strips setuid and setgid from regular files.

Concurrent lookups of a replacement share one inode number. A hard link can succeed even when the mount has used its entire descriptor budget. A no-replace rename to an absent destination returns `EINVAL` for directories, files on overlayfs and files the host refuses to hard-link. Ordinary renames still use the host's rename operation.
