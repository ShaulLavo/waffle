---
"@waffle-os/runtime": patch
---

When no filesystem has an entry at `/dev/null`, `path_filestat_get` of `/dev/null` now reports a character device. It used to return `ENOENT`, so `stat /dev/null` and `test -c /dev/null` failed in a guest whose open of the same path worked. It now reports what `fd_filestat_get` of an opened `/dev/null` reports, with or without the follow flag and through any path spelling or symbolic link that reaches it: device number 1:3, mode `0666`, size 0 and one fixed inode.

The `fd_filestat_get` side applies with or without devfs. An opened `/dev/null` now reports that inode and mode `0666`, where it reported inode 0 and no mode. With devfs mounted, `path_filestat_get` still reports devfs's own `/dev/null` node.
