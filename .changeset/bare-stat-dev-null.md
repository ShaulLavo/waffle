---
"@waffle-os/runtime": patch
---

`path_filestat_get` of `/dev/null` now reports a character device when the filesystem has no entry there. It used to return `ENOENT`, so `stat /dev/null` and `test -c /dev/null` failed in a guest whose open of the same path worked. It reports what `fd_filestat_get` of an opened `/dev/null` reports, with or without the follow flag. Both now report devfs's `/dev/null` stat: device number 1:3, mode `0666`, size 0 and one fixed inode.
