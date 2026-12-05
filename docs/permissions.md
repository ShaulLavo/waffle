# Inode mode and effective access

The VFS kernel checks inode permissions during filesystem operations. WASI guests can query permissions and update inode modes using the `runtime_fs` imports described in [Host ABI](host-abi.md#inode-permission-query). The implementation lives in `packages/waffle/vfs/permissions.ts` and the WASI adapter.

## Guest identity

Every guest runs as one virtual principal: uid and gid 1000. Waffle's shared libc reports that principal from `getuid`, `geteuid`, `getgid` and `getegid`. `getpwuid(1000)` and `getpwnam("user")` return the entry `user:x:1000:1000::$HOME:/bin/sh`, with home `/` when `HOME` is unset or relative; other names and ids return `NULL`. Setting ids is unsupported. `st_uid` and `st_gid` report each inode's own owner from the [extended filestat](host-abi.md#libc-profile-imports), so a root-owned device node reports 0.

New files and directories take the mode their creator asked for, less the process umask, in the same operation. The filesystem kernel keeps one live umask per process, which starts at `022` and passes to each spawned child. See [Libc profile imports](host-abi.md#libc-profile-imports).
