# `/proc` entries that still differ from Linux

Status: **Approved**. Owner: the `/proc` (procfs) track. One small fix PR each, each with a test
against the Linux behaviour below. The code is `packages/waffle/vfs/procfs.ts`; the Linux
references are to `fs/proc/` in the kernel source.

## `readlink` on a reaped `exe` or `fd/N` fails `ENOENT`

Linux's `proc_pid_readlink` and `proc_pid_get_link` (`base.c`) return `EACCES` once the task is
gone, because `proc_fd_access_allowed` fails when `get_proc_task` finds no task. Waffle's
`readlink` calls `requireProcess(binding, Errno.ENOENT)`, so it fails `ENOENT`. Only an open that
holds the link's inode itself reaches this, such as an `O_PATH | O_NOFOLLOW` open. Fix: fail
`EACCES` for a reaped pid, and keep `ENOENT` for a zombie, whose links Linux also refuses.

## `fd/N` mode and size do not follow the descriptor

Linux's `proc_fd_instantiate` (`fd.c`) sets the link's mode from the descriptor's open mode:
`S_IRUSR | S_IXUSR` (0o500) when it can read, `S_IWUSR | S_IXUSR` (0o300) when it can write, and
0o700 for both. It sets `i_size = 64`. Waffle reports 0o500 for every descriptor, and the size is
the label's length. Fix: carry the descriptor's access in `ProcfsProcessSnapshot.fds` and derive
the mode from it in `ENTRY_SHAPES`. Report size 64 while the descriptor is open.

## A live `exe` reports its target's length as its size

Linux's `exe` is a `LNK` entry with `i_size` 0 (`base.c`, `tgid_base_stuff`), and `readlink`
answers without a size. Waffle's `entrySize` returns the executable path's length. Fix: size 0,
as for every other `/proc/<pid>` entry. Check that no caller sizes a `readlink` buffer from it.

## `readdir` of a zombie's `fd` directory fails `ENOENT`

Linux's `proc_readfd_common` (`fd.c`) lists only `.` and `..` for a zombie: its task still exists,
but `exit_files` has released its descriptor table. Waffle's `readDirectory` calls
`requireProcess`, which refuses every zombie entry except the pid directory and `status`. Fix:
list a zombie's open `fd` directory as empty, and keep `ENOENT` after the reap, as Linux does.
