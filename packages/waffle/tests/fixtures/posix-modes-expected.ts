/**
 * Output of `tests/fixtures/posix-modes-guest.c` under umask 022. The first four cases print the
 * same lines natively on Linux; `principal` and `spawn-umask` are Waffle's own.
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
} as const;

const waffleOnlyPosixModeCases = {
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
  "plain-stat regular=1",
  "plain-mkstemp 1",
  "plain-mkdtemp 1",
  "plain-uid 1000",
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
