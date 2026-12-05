# Inode mode and effective access

The VFS kernel checks inode permissions during filesystem operations. WASI guests can query permissions and update inode modes using the `runtime_fs` imports described in [Host ABI](host-abi.md#inode-permission-query). The implementation lives in `packages/waffle/vfs/permissions.ts` and the WASI adapter.

## Guest identity

Every guest runs as one virtual principal: uid and gid 1000. It owns every inode, so it can change any inode's mode. Waffle's shared libc reports that principal from `getuid`, `geteuid`, `getgid` and `getegid` and as `st_uid` and `st_gid`. `getpwuid(1000)` and `getpwnam("user")` return the entry `user:x:1000:1000::$HOME:/bin/sh`, with home `/` when `HOME` is unset or relative; other names and ids return `NULL`. Setting ids is unsupported.

New files and directories take the mode their creator asked for, less the process umask, which starts at `022`. See [initial process umask](host-abi.md#initial-process-umask) and [Preview 1 filestat modes](host-abi.md#modes-in-preview-1-filestat).
