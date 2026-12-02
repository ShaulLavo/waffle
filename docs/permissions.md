# Inode mode and effective access

The VFS kernel checks inode permissions during filesystem operations. WASI guests can query permissions and update inode modes using the `runtime_fs` imports described in [Host ABI](host-abi.md#inode-permission-query). The implementation lives in `packages/waffle/vfs/permissions.ts` and the WASI adapter.
