---
"@waffle-os/runtime": patch
---

`HostDirectoryDriver` writes to its host directory unless it is opened with `readOnly: true`: guests can create, write, truncate, link, rename and remove files and directories, change modes and set times. Setuid and setgid never reach a host file. On filesystems whose birth times are stable (ext4, XFS, Btrfs, tmpfs), the identity check also compares each file's birth time, so a host file that reuses a removed file's inode number is never taken for it. A host change that completed never fails the guest's call, and on overlayfs a no-replace rename of a file renames rather than linking, so the file keeps its inode number. An open whose file a rename replaces between the path walk and the open walks the path again instead of failing `ENOENT`.
