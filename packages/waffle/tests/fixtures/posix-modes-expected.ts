/**
 * Output of `tests/fixtures/posix-modes-guest.c` under umask 022. The portable cases print the
 * same lines natively on Linux; `stat-blocks`, `principal` and `spawn-umask` are Waffle's own.
 */
export const portablePosixModeCases = {
  chmod: [
    "chmod-stat 0640",
    "chmod-fstat 0640",
    "fchmod-stat 0600",
    "fchmod-fstat 0600",
    "fchmodat-lstat 0444 regular=1",
    "fstatat 0755",
    "chmod-dir 0700 directory=1",
    "symlink-lstat 0777 link=1",
    "chmod-follows-link 0600",
    "fchmodat-nofollow-link -1 ENOTSUP",
    "chmod-missing -1 ENOENT",
  ],
  umask: [
    "umask-initial 0022",
    "open-0666-umask-027 0640",
    "open-0666-umask-027-stat 0640",
    "open-excl-0755-umask-027 0750",
    "mkdir-0777-umask-027 0750",
    "openat-0600-umask-027 0600",
    "mkdirat-0750-umask-027 0750",
    "open-dangling-link-target-0666-umask-027 0640",
    "open-existing-keeps 0640",
    "umask-previous 0027",
    "open-0666-umask-000 0666",
    "mkdir-0777-umask-000 0777",
    "open-0666-umask-077 0600",
    "mkdir-0666-umask-077 0600",
    "fopen-umask-077 0600",
    "creat-0644-umask-077 0600",
    "open-0666-umask-022 0644",
    "mkdir-0777-umask-022 0755",
  ],
  mkstemp: [
    "mkstemp-0 template-replaced=1 0600",
    "mkstemp-1 template-replaced=1 0600",
    "mkstemp-2 template-replaced=1 0600",
    "mkstemp-unique 1",
    "mkostemp-append 1 0600",
    "mkdtemp 0700",
    "mkstemp-invalid -1 EINVAL",
  ],
  identity: [
    "uid-matches-euid 1",
    "gid-matches-egid 1",
    "getpwuid-uid 1",
    "getpwuid-home-absolute 1",
    "getpwnam-uid 1",
    "getpwuid_r 0 1",
    "getpwuid_r-name 1",
    "getpwuid_r-small ERANGE",
    "getpwuid_r-exact 1",
    "getpwnam_r-exact 1",
    "owner-is-caller 1 1",
  ],
  access: [
    "zero-f 0",
    "zero-r -1 EACCES",
    "zero-w -1 EACCES",
    "zero-x -1 EACCES",
    "rw-rw 0",
    "rw-x -1 EACCES",
    "exec-x 0",
    "sub-x 0",
    "locked-x -1 EACCES",
    "locked-inside-f -1 EACCES",
    "missing-f -1 ENOENT",
    "faccessat-exec-x 0",
    "faccessat-eaccess-exec-x 0",
    "faccessat-eaccess-rw-x -1 EACCES",
    "faccessat-fdcwd-exec-x 0",
  ],
  cwd: [
    "chdir-sub 1",
    "getcwd-after-rename 1",
    "rel-after-rename 2 ok",
    "fchdir-dir 1",
    "fchdir-file -1 ENOTDIR",
    "fchdir-badfd -1 EBADF",
    "chdir-missing -1 ENOENT",
    "getcwd-tiny 1 ERANGE",
  ],
  fifo: [
    "mkfifo-0666-umask-022 0644 fifo=1",
    "mkfifo-lstat fifo=1 regular=0",
    "mkfifo-d_type fifo=1",
    "mkfifoat-0666-umask-077 0600 fifo=1",
    "mknod-fifo-0640 0640 fifo=1",
    "mknodat-fifo-0600 0600 fifo=1",
    "chmod-fifo 0600 fifo=1",
    "mkfifo-existing-fifo -1 EEXIST",
    "mkfifo-existing-file -1 EEXIST",
    "mkfifo-dangling-link -1 EEXIST",
    "mkfifo-missing-parent -1 ENOENT",
    "mkfifo-trailing-slash -1 ENOENT",
    "mkfifo-under-file -1 ENOTDIR",
    "mknod-char -1 EPERM",
    "mknod-block -1 EPERM",
    "mknod-regular 0640 regular=1 size=0",
    "unlink-fifo gone=1",
  ],
} as const;

const waffleOnlyPosixModeCases = {
  "stat-blocks": [
    "empty blocks=0 blksize=4096",
    "tiny blocks=8 blksize=4096",
    "inline blocks=8 blksize=4096",
    "one-page blocks=8 blksize=4096",
    "two-pages blocks=16 blksize=4096",
    "dir blocks=0 blksize=4096",
    "sym blocks=0 blksize=4096",
    "stdout blocks=0 blksize=0",
    "faccessat-nofollow -1 EINVAL",
  ],
  principal: [
    "principal uid=1000 gid=1000 name=user dir=/home/user shell=/bin/sh",
    "getpwuid-other 1",
    "getpwnam-other 1",
    "getpwuid_r-size 27 getpwnam_r-size 27",
  ],
  "spawn-umask": [
    "parent-initial umask=0022 created=0644",
    "child-inherits-027 umask=0027 created=0640",
    "child-before-077 umask=0027 created=0640",
    "grandchild-inherits-077 umask=0077 created=0600",
    "exec-source-before-007 umask=0027 created=0640",
    "exec-keeps-007 umask=0007 created=0660",
    "failed-exec 1",
    "after-failed-exec umask=0037 created=0640",
  ],
} as const;

/** The `plain` case of the program built without Waffle's libc profile, on a stock host. */
export const plainPosixModeLines = [
  "plain-fchmod -1 ENOSYS",
  "plain-chmod -1 ENOSYS",
  "plain-umask 0022 0022",
  "plain-stat regular=1 blocks=0 blksize=0",
  "plain-access 0 0",
  "plain-faccessat-nofollow -1 EINVAL",
  "plain-mkstemp 1",
  "plain-mkdtemp 1",
  "plain-uid 1000",
  "plain-mkfifo -1 ENOSYS",
] as const;

export type PosixModeCase =
  | keyof typeof portablePosixModeCases
  | keyof typeof waffleOnlyPosixModeCases;

export const posixModeCases: Readonly<Record<PosixModeCase, readonly string[]>> = {
  ...portablePosixModeCases,
  ...waffleOnlyPosixModeCases,
};

/** The program's path in the guest filesystem, and the `HOME` its runs see. */
export const posixModesProgram = "/bin/posix-modes";
export const posixModesHome = "/home/user";
