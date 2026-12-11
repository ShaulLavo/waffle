// POSIX file modes, umask, identity and temporary files through the shared libc.
// `posix-modes CASE DIR` works in the existing directory DIR and prints one line
// per check. The chmod, umask, mkstemp, identity, access, cwd, fifo, fifo-open, fifo-peers,
// poll-hangups, pty-hangup, readdir-types, create-slash and open-slash cases print the same
// lines natively on Linux under umask 022; stat-blocks, principal and spawn-umask are Waffle-only.
// mkstemp-once makes one temporary file, for hosts that script random_get.
// Built with POSIX_MODES_PLAIN, the program links no Waffle profile and runs the
// `plain` case on stock Preview 1 hosts.
#define _GNU_SOURCE
#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <termios.h>
#include <unistd.h>
#if defined(__wasi__) && !defined(POSIX_MODES_PLAIN)
#include <wasi/libc-find-relpath.h>
#endif

static char path_buffer[4][512];

static const char *at(int slot, const char *dir, const char *name) {
  snprintf(path_buffer[slot], sizeof path_buffer[slot], "%s/%s", dir, name);
  return path_buffer[slot];
}

static const char *access_name(int flags) {
  switch (flags & O_ACCMODE) {
  case O_RDONLY:
    return "rdonly";
  case O_WRONLY:
    return "wronly";
  case O_RDWR:
    return "rdwr";
  default:
    return "other";
  }
}

static int nonblocking(int fd) { return (fcntl(fd, F_GETFL) & O_NONBLOCK) != 0; }

static const char *error_name(int error) {
  switch (error) {
  case ENOTSUP:
    return "ENOTSUP";
  case ENOSYS:
    return "ENOSYS";
  case ENOENT:
    return "ENOENT";
  case EEXIST:
    return "EEXIST";
  case EINVAL:
    return "EINVAL";
  case EACCES:
    return "EACCES";
  case EROFS:
    return "EROFS";
  case EIO:
    return "EIO";
  case EBADF:
    return "EBADF";
  case ENOTDIR:
    return "ENOTDIR";
  case EISDIR:
    return "EISDIR";
  case ELOOP:
    return "ELOOP";
  case ERANGE:
    return "ERANGE";
  case ENXIO:
    return "ENXIO";
  case EAGAIN:
    return "EAGAIN";
  case ESPIPE:
    return "ESPIPE";
  case EPERM:
    return "EPERM";
  case EPIPE:
    return "EPIPE";
  case ENOTTY:
    return "ENOTTY";
  default:
    return strerror(error);
  }
}

static void fail(const char *what) {
  printf("FAIL %s: %s\n", what, strerror(errno));
  exit(1);
}

static void mode_line(const char *label, const char *path) {
  struct stat st;
  if (stat(path, &st) != 0) fail(label);
  printf("%s %04o\n", label, (unsigned)(st.st_mode & 07777));
}

static void fd_mode_line(const char *label, int fd) {
  struct stat st;
  if (fstat(fd, &st) != 0) fail(label);
  printf("%s %04o\n", label, (unsigned)(st.st_mode & 07777));
}

static int create(const char *path, int flags, mode_t mode) {
  int fd = open(path, flags | O_CREAT | O_WRONLY, mode);
  if (fd < 0) fail(path);
  return fd;
}

static void chmod_case(const char *dir) {
  const char *file = at(0, dir, "file");
  int fd = create(file, O_EXCL, 0644);
  if (chmod(file, 0640) != 0) fail("chmod");
  mode_line("chmod-stat", file);
  fd_mode_line("chmod-fstat", fd);
  if (fchmod(fd, 0600) != 0) fail("fchmod");
  mode_line("fchmod-stat", file);
  fd_mode_line("fchmod-fstat", fd);
  close(fd);
  if (fchmodat(AT_FDCWD, file, 0444, 0) != 0) fail("fchmodat");
  struct stat st;
  if (lstat(file, &st) != 0) fail("lstat");
  printf("fchmodat-lstat %04o regular=%d\n", (unsigned)(st.st_mode & 07777), S_ISREG(st.st_mode));
  int parent = open(dir, O_RDONLY | O_DIRECTORY);
  if (parent < 0) fail("open dir");
  if (fchmodat(parent, "file", 0755, 0) != 0) fail("fchmodat relative");
  if (fstatat(parent, "file", &st, 0) != 0) fail("fstatat");
  printf("fstatat %04o\n", (unsigned)(st.st_mode & 07777));
  const char *sub = at(1, dir, "sub");
  if (mkdir(sub, 0755) != 0) fail("mkdir");
  if (chmod(sub, 0700) != 0) fail("chmod dir");
  if (stat(sub, &st) != 0) fail("stat dir");
  printf("chmod-dir %04o directory=%d\n", (unsigned)(st.st_mode & 07777), S_ISDIR(st.st_mode));
  const char *link = at(2, dir, "link");
  if (symlink("file", link) != 0) fail("symlink");
  if (lstat(link, &st) != 0) fail("lstat link");
  printf("symlink-lstat %04o link=%d\n", (unsigned)(st.st_mode & 07777), S_ISLNK(st.st_mode));
  if (chmod(link, 0600) != 0) fail("chmod through link");
  mode_line("chmod-follows-link", file);
  int refused = fchmodat(AT_FDCWD, link, 0644, AT_SYMLINK_NOFOLLOW);
  printf("fchmodat-nofollow-link %d %s\n", refused, refused == 0 ? "ok" : error_name(errno));
  int missing = chmod(at(3, dir, "missing"), 0600);
  printf("chmod-missing %d %s\n", missing, error_name(errno));
  close(parent);
}

static void umask_case(const char *dir) {
  printf("umask-initial %04o\n", (unsigned)umask(027));
  int fd = create(at(0, dir, "u027-0666"), 0, 0666);
  fd_mode_line("open-0666-umask-027", fd);
  close(fd);
  mode_line("open-0666-umask-027-stat", path_buffer[0]);
  fd = create(at(0, dir, "u027-0755"), O_EXCL, 0755);
  fd_mode_line("open-excl-0755-umask-027", fd);
  close(fd);
  if (mkdir(at(0, dir, "d027"), 0777) != 0) fail("mkdir");
  mode_line("mkdir-0777-umask-027", path_buffer[0]);
  int parent = open(dir, O_RDONLY | O_DIRECTORY);
  if (parent < 0) fail("open dir");
  fd = openat(parent, "at027", O_CREAT | O_WRONLY, 0600);
  if (fd < 0) fail("openat");
  fd_mode_line("openat-0600-umask-027", fd);
  close(fd);
  if (mkdirat(parent, "dat027", 0750) != 0) fail("mkdirat");
  mode_line("mkdirat-0750-umask-027", at(0, dir, "dat027"));
  close(parent);
  // O_CREAT through a dangling symbolic link creates its target with the mode.
  if (symlink("dangle-target", at(0, dir, "dangle")) != 0) fail("symlink dangling");
  fd = create(path_buffer[0], 0, 0666);
  close(fd);
  mode_line("open-dangling-link-target-0666-umask-027", at(0, dir, "dangle-target"));
  // O_CREAT on an existing file leaves its mode alone.
  fd = create(at(0, dir, "u027-0666"), 0, 0600);
  fd_mode_line("open-existing-keeps", fd);
  close(fd);
  printf("umask-previous %04o\n", (unsigned)umask(0));
  fd = create(at(0, dir, "u000-0666"), O_TRUNC, 0666);
  fd_mode_line("open-0666-umask-000", fd);
  close(fd);
  if (mkdir(at(0, dir, "d000"), 0777) != 0) fail("mkdir 000");
  mode_line("mkdir-0777-umask-000", path_buffer[0]);
  umask(077);
  fd = create(at(0, dir, "u077-0666"), O_EXCL, 0666);
  fd_mode_line("open-0666-umask-077", fd);
  close(fd);
  if (mkdir(at(0, dir, "d077"), 0666) != 0) fail("mkdir 077");
  mode_line("mkdir-0666-umask-077", path_buffer[0]);
  FILE *file = fopen(at(0, dir, "fopen077"), "w");
  if (!file) fail("fopen");
  fclose(file);
  mode_line("fopen-umask-077", path_buffer[0]);
  fd = creat(at(0, dir, "creat077"), 0644);
  if (fd < 0) fail("creat");
  close(fd);
  mode_line("creat-0644-umask-077", path_buffer[0]);
  umask(022);
  fd = create(at(0, dir, "u022-0666"), 0, 0666);
  fd_mode_line("open-0666-umask-022", fd);
  close(fd);
  if (mkdir(at(0, dir, "d022"), 0777) != 0) fail("mkdir 022");
  mode_line("mkdir-0777-umask-022", path_buffer[0]);
}

static int unique_name(const char *a, const char *b, const char *c) {
  return strcmp(a, b) != 0 && strcmp(a, c) != 0 && strcmp(b, c) != 0;
}

static void mkstemp_case(const char *dir) {
  char names[3][512];
  for (int i = 0; i < 3; i++) {
    snprintf(names[i], sizeof names[i], "%s/tmp.XXXXXX", dir);
    int fd = mkstemp(names[i]);
    if (fd < 0) fail("mkstemp");
    if (write(fd, "x", 1) != 1) fail("write");
    printf("mkstemp-%d template-replaced=%d", i, strstr(names[i], "XXXXXX") == NULL);
    fd_mode_line("", fd);
    close(fd);
  }
  printf("mkstemp-unique %d\n", unique_name(names[0], names[1], names[2]));
  char ostemp[512];
  snprintf(ostemp, sizeof ostemp, "%s/os.XXXXXX", dir);
  int fd = mkostemp(ostemp, O_APPEND);
  if (fd < 0) fail("mkostemp");
  printf("mkostemp-append %d", (fcntl(fd, F_GETFL) & O_APPEND) != 0);
  fd_mode_line("", fd);
  close(fd);
  char temp_dir[512];
  snprintf(temp_dir, sizeof temp_dir, "%s/dir.XXXXXX", dir);
  if (!mkdtemp(temp_dir)) fail("mkdtemp");
  mode_line("mkdtemp", temp_dir);
  char bad[] = "no-placeholder";
  int invalid = mkstemp(bad);
  printf("mkstemp-invalid %d %s\n", invalid, error_name(errno));
}

// One mkstemp in DIR. Prints the file's name, or the error and the restored template.
static void mkstemp_once_case(const char *dir) {
  char name[512];
  snprintf(name, sizeof name, "%s/once.XXXXXX", dir);
  int fd = mkstemp(name);
  const char *base = strrchr(name, '/') + 1;
  if (fd < 0) {
    printf("mkstemp-once -1 %s %s\n", error_name(errno), base);
    return;
  }
  printf("mkstemp-once %s\n", base);
  close(fd);
}

// getpwnam_r for NAME, or getpwuid_r for the caller when NAME is NULL.
static int lookup_r(const char *name, struct passwd *entry, char *buf, size_t size,
                    struct passwd **result) {
  if (name) return getpwnam_r(name, entry, buf, size, result);
  return getpwuid_r(getuid(), entry, buf, size, result);
}

// TEXT is a string that starts and ends inside BUF.
static int inside(const char *text, const char *buf, size_t size) {
  if (text < buf || text >= buf + size) return 0;
  return memchr(text, 0, (size_t)(buf + size - text)) != NULL;
}

static int self_contained(const struct passwd *entry, const char *buf, size_t size) {
  return inside(entry->pw_name, buf, size) && inside(entry->pw_passwd, buf, size) &&
         inside(entry->pw_gecos, buf, size) && inside(entry->pw_dir, buf, size) &&
         inside(entry->pw_shell, buf, size);
}

// The smallest buffer the lookup accepts. Every smaller one must fail with ERANGE and no
// result, and the accepted result must keep all of its strings in the buffer; otherwise 0.
static size_t exact_size(const char *name) {
  for (size_t size = 1; size <= 4096; size++) {
    char *buf = malloc(size);
    struct passwd entry, *result = NULL;
    int error = lookup_r(name, &entry, buf, size, &result);
    int whole = error == 0 && result == &entry && self_contained(&entry, buf, size);
    free(buf);
    if (error == 0) return whole ? size : 0;
    if (error != ERANGE || result) return 0;
  }
  return 0;
}

static void identity_case(const char *dir) {
  printf("uid-matches-euid %d\n", getuid() == geteuid());
  printf("gid-matches-egid %d\n", getgid() == getegid());
  struct passwd *pw = getpwuid(getuid());
  if (!pw) fail("getpwuid");
  printf("getpwuid-uid %d\n", pw->pw_uid == getuid());
  printf("getpwuid-home-absolute %d\n", pw->pw_dir[0] == '/');
  char name[256];
  snprintf(name, sizeof name, "%s", pw->pw_name);
  struct passwd *named = getpwnam(name);
  printf("getpwnam-uid %d\n", named && named->pw_uid == getuid());
  struct passwd entry, *result = NULL;
  char buffer[1024];
  int found = getpwuid_r(getuid(), &entry, buffer, sizeof buffer, &result);
  printf("getpwuid_r %d %d\n", found, result == &entry);
  printf("getpwuid_r-name %d\n", result && strcmp(entry.pw_name, name) == 0);
  char tiny[1];
  int small = getpwuid_r(getuid(), &entry, tiny, sizeof tiny, &result);
  printf("getpwuid_r-small %s\n", small == ERANGE && !result ? "ERANGE" : "unexpected");
  printf("getpwuid_r-exact %d\n", exact_size(NULL) > 0);
  printf("getpwnam_r-exact %d\n", exact_size(name) > 0);
  int fd = create(at(0, dir, "owned"), O_EXCL, 0644);
  struct stat st;
  if (fstat(fd, &st) != 0) fail("fstat owned");
  printf("owner-is-caller %d %d\n", st.st_uid == getuid(), st.st_gid == getgid());
  close(fd);
}

static void principal_case(void) {
  struct passwd *pw = getpwuid(getuid());
  printf("principal uid=%u gid=%u name=%s dir=%s shell=%s\n", (unsigned)getuid(), (unsigned)getgid(),
         pw ? pw->pw_name : "?", pw ? pw->pw_dir : "?", pw ? pw->pw_shell : "?");
  printf("getpwuid-other %d\n", getpwuid(0) == NULL);
  printf("getpwnam-other %d\n", getpwnam("root") == NULL);
  // "user", "x", "", $HOME and "/bin/sh", each with its terminator.
  printf("getpwuid_r-size %zu getpwnam_r-size %zu\n", exact_size(NULL), exact_size("user"));
}

static void report_umask(const char *dir, const char *label) {
  mode_t mask = umask(0);
  umask(mask);
  int fd = create(at(0, dir, label), O_EXCL, 0666);
  struct stat st;
  if (fstat(fd, &st) != 0) fail("fstat report");
  close(fd);
  printf("%s umask=%04o created=%04o\n", label, (unsigned)mask, (unsigned)(st.st_mode & 07777));
}

static void print_access(const char *label, int result) {
  if (result == 0) printf("%s 0\n", label);
  else printf("%s -1 %s\n", label, error_name(errno));
}

static void access_case(const char *dir) {
  const char *rw = at(0, dir, "rw");
  const char *exec_file = at(1, dir, "exec");
  const char *zero = at(2, dir, "zero");
  int fd = create(rw, O_EXCL, 0644);
  close(fd);
  fd = create(exec_file, O_EXCL, 0755);
  close(fd);
  fd = create(zero, O_EXCL, 0000);
  close(fd);
  const char *sub = at(3, dir, "sub");
  if (mkdir(sub, 0755) != 0) fail("mkdir sub");
  char locked[512], inside[512];
  snprintf(locked, sizeof locked, "%s/locked", dir);
  snprintf(inside, sizeof inside, "%s/locked/inside", dir);
  if (mkdir(locked, 0755) != 0) fail("mkdir locked");
  fd = create(inside, O_EXCL, 0755);
  close(fd);
  if (chmod(locked, 0600) != 0) fail("chmod locked");

  print_access("zero-f", access(zero, F_OK));
  print_access("zero-r", access(zero, R_OK));
  print_access("zero-w", access(zero, W_OK));
  print_access("zero-x", access(zero, X_OK));
  print_access("rw-rw", access(rw, R_OK | W_OK));
  print_access("rw-x", access(rw, X_OK));
  print_access("exec-x", access(exec_file, X_OK));
  print_access("sub-x", access(sub, X_OK));
  print_access("locked-x", access(locked, X_OK));
  print_access("locked-inside-f", access(inside, F_OK));
  print_access("missing-f", access(at(3, dir, "missing"), F_OK));

  int parent = open(dir, O_RDONLY | O_DIRECTORY);
  if (parent < 0) fail("open dir");
  print_access("faccessat-exec-x", faccessat(parent, "exec", X_OK, 0));
  print_access("faccessat-eaccess-exec-x", faccessat(parent, "exec", X_OK, AT_EACCESS));
  print_access("faccessat-eaccess-rw-x", faccessat(parent, "rw", X_OK, AT_EACCESS));
  print_access("faccessat-fdcwd-exec-x", faccessat(AT_FDCWD, exec_file, X_OK, AT_EACCESS));
  close(parent);

  if (chmod(locked, 0755) != 0) fail("restore locked");
}

static void access_once_case(const char *dir) {
  const char *target = at(0, dir, "target");
  print_access("access-once", access(target, R_OK));
}

static void write_sized(const char *path, size_t size) {
  int fd = create(path, O_EXCL, 0644);
  if (size > 0) {
    char *buf = malloc(size);
    if (!buf) fail("malloc");
    memset(buf, 'a', size);
    if (write(fd, buf, size) != (ssize_t)size) fail("write sized");
    free(buf);
  }
  close(fd);
}

static void stat_blocks_line(const char *label, const char *path, int follow) {
  struct stat st;
  if ((follow ? stat(path, &st) : lstat(path, &st)) != 0) fail(label);
  printf("%s blocks=%lld blksize=%lld\n", label, (long long)st.st_blocks,
         (long long)st.st_blksize);
}

static void stat_blocks_case(const char *dir) {
  write_sized(at(0, dir, "empty"), 0);
  write_sized(at(0, dir, "tiny"), 1);
  write_sized(at(0, dir, "inline"), 256);
  write_sized(at(0, dir, "one-page"), 4096);
  write_sized(at(0, dir, "two-pages"), 4097);
  const char *sub = at(1, dir, "sub");
  if (mkdir(sub, 0755) != 0) fail("mkdir sub");
  const char *sym = at(2, dir, "sym");
  if (symlink("one-page", sym) != 0) fail("symlink");

  stat_blocks_line("empty", at(0, dir, "empty"), 1);
  stat_blocks_line("tiny", at(0, dir, "tiny"), 1);
  stat_blocks_line("inline", at(0, dir, "inline"), 1);
  stat_blocks_line("one-page", at(0, dir, "one-page"), 1);
  stat_blocks_line("two-pages", at(0, dir, "two-pages"), 1);
  stat_blocks_line("dir", sub, 1);
  stat_blocks_line("sym", sym, 0);

  struct stat out_st;
  if (fstat(1, &out_st) != 0) fail("fstat stdout");
  printf("stdout blocks=%lld blksize=%lld\n", (long long)out_st.st_blocks,
         (long long)out_st.st_blksize);
  print_access("faccessat-nofollow",
               faccessat(AT_FDCWD, at(0, dir, "tiny"), F_OK, AT_SYMLINK_NOFOLLOW));
}

static void kind_line(const char *label, const char *path) {
  struct stat st;
  if (stat(path, &st) != 0) fail(label);
  printf("%s %04o fifo=%d\n", label, (unsigned)(st.st_mode & 07777), S_ISFIFO(st.st_mode));
}

static void refused_line(const char *label, int status) {
  printf("%s %d %s\n", label, status, status == 0 ? "ok" : error_name(errno));
}

// The d_type readdir reports for NAME in DIR, or -1 when NAME is missing.
static int entry_type(const char *dir, const char *name) {
  DIR *stream = opendir(dir);
  if (!stream) fail("opendir");
  int type = -1;
  struct dirent *entry;
  while ((entry = readdir(stream)) != NULL)
    if (strcmp(entry->d_name, name) == 0) type = entry->d_type;
  closedir(stream);
  return type;
}

// FIFO creation: mkfifo, mkfifoat and mknod under the umask, how stat, lstat and
// readdir name the node, and the errors creation reports. No case opens a FIFO.
static void fifo_case(const char *dir) {
  const char *fifo = at(0, dir, "fifo");
  if (mkfifo(fifo, 0666) != 0) fail("mkfifo");
  kind_line("mkfifo-0666-umask-022", fifo);
  struct stat st;
  if (lstat(fifo, &st) != 0) fail("lstat fifo");
  printf("mkfifo-lstat fifo=%d regular=%d\n", S_ISFIFO(st.st_mode), S_ISREG(st.st_mode));
  printf("mkfifo-d_type fifo=%d\n", entry_type(dir, "fifo") == DT_FIFO);
  int parent = open(dir, O_RDONLY | O_DIRECTORY);
  if (parent < 0) fail("open dir");
  umask(077);
  if (mkfifoat(parent, "fifo-at", 0666) != 0) fail("mkfifoat");
  umask(022);
  kind_line("mkfifoat-0666-umask-077", at(1, dir, "fifo-at"));
  if (mknod(at(1, dir, "node"), S_IFIFO | 0640, 0) != 0) fail("mknod fifo");
  kind_line("mknod-fifo-0640", path_buffer[1]);
  if (mknodat(parent, "node-at", S_IFIFO | 0600, 0) != 0) fail("mknodat fifo");
  kind_line("mknodat-fifo-0600", at(1, dir, "node-at"));
  if (chmod(fifo, 0600) != 0) fail("chmod fifo");
  kind_line("chmod-fifo", fifo);
  close(create(at(1, dir, "file"), O_EXCL, 0644));
  if (symlink("missing", at(2, dir, "dangling")) != 0) fail("symlink");
  refused_line("mkfifo-existing-fifo", mkfifo(fifo, 0600));
  refused_line("mkfifo-existing-file", mkfifo(path_buffer[1], 0600));
  refused_line("mkfifo-dangling-link", mkfifo(path_buffer[2], 0600));
  refused_line("mkfifo-missing-parent", mkfifo(at(3, dir, "missing/fifo"), 0600));
  refused_line("mkfifo-trailing-slash", mkfifo(at(3, dir, "new/"), 0600));
  refused_line("mkfifo-under-file", mkfifo(at(3, dir, "file/fifo"), 0600));
  // Linux lets anyone make character device 0, its overlay whiteout, so both
  // devices name a nonzero number (WASI has no <sys/sysmacros.h> makedev).
  const dev_t device = 0x103;
  refused_line("mknod-char", mknod(at(3, dir, "char"), S_IFCHR | 0600, device));
  refused_line("mknod-block", mknod(at(3, dir, "block"), S_IFBLK | 0600, device));
  if (mknod(at(3, dir, "regular"), S_IFREG | 0640, 0) != 0) fail("mknod regular");
  if (stat(path_buffer[3], &st) != 0) fail("stat regular");
  printf("mknod-regular %04o regular=%d size=%lld\n", (unsigned)(st.st_mode & 07777),
         S_ISREG(st.st_mode), (long long)st.st_size);
  // truncate sets a regular file's size. A FIFO fails EINVAL without being opened, and a
  // directory EISDIR.
  refused_line("truncate-file", truncate(path_buffer[1], 3));
  if (stat(path_buffer[1], &st) != 0) fail("stat file");
  printf("truncate-file-size %lld\n", (long long)st.st_size);
  refused_line("truncate-fifo", truncate(fifo, 0));
  refused_line("truncate-dir", truncate(dir, 0));
  refused_line("truncate-missing", truncate(at(3, dir, "missing"), 0));
  // A negative length is EINVAL before the lookup.
  refused_line("truncate-negative", truncate(path_buffer[1], -1));
  refused_line("truncate-negative-missing", truncate(path_buffer[3], -1));
  // A descriptor's name reaches its inode, and write permission is the inode's, not the
  // descriptor's access mode. /dev/null is a device.
  char alias[32];
  int held = open(path_buffer[1], O_RDONLY);
  if (held < 0) fail("open file");
  snprintf(alias, sizeof alias, "/dev/fd/%d", held);
  refused_line("truncate-devfd", truncate(alias, 2));
  snprintf(alias, sizeof alias, "/proc/self/fd/%d", held);
  refused_line("truncate-procfd", truncate(alias, 1));
  if (fstat(held, &st) != 0) fail("fstat file");
  printf("truncate-devfd-size %lld\n", (long long)st.st_size);
  close(held);
  snprintf(alias, sizeof alias, "/dev/fd/%d", parent);
  refused_line("truncate-devfd-dir", truncate(alias, 0));
  refused_line("truncate-devnull", truncate("/dev/null", 0));
  close(create(at(3, dir, "readonly"), O_EXCL, 0444));
  refused_line("truncate-readonly", truncate(path_buffer[3], 0));
  // Write permission comes before the size.
  refused_line("truncate-readonly-huge", truncate(path_buffer[3], INT64_MAX));
  held = open(path_buffer[3], O_RDONLY);
  if (held < 0) fail("open readonly");
  snprintf(alias, sizeof alias, "/dev/fd/%d", held);
  refused_line("truncate-devfd-readonly", truncate(alias, 0));
  refused_line("truncate-devfd-readonly-huge", truncate(alias, INT64_MAX));
  close(held);
  refused_line("open-fifo-creat-excl", open(fifo, O_RDWR | O_CREAT | O_EXCL, 0600));
  refused_line("open-fifo-directory", open(fifo, O_RDONLY | O_DIRECTORY));
  kind_line("fifo-after-refusals", fifo);
  if (mkdir(at(3, dir, "locked"), 0755) != 0) fail("mkdir locked");
  close(create(at(1, dir, "locked/file"), O_EXCL, 0644));
  if (chmod(path_buffer[3], 0555) != 0) fail("lock dir");
  refused_line("mkfifo-unwritable-dir", mkfifo(at(1, dir, "locked/fifo"), 0600));
  refused_line("mkfifo-unwritable-existing", mkfifo(at(1, dir, "locked/file"), 0600));
  if (chmod(path_buffer[3], 0755) != 0) fail("chmod locked");
  if (unlink(fifo) != 0) fail("unlink fifo");
  printf("unlink-fifo gone=%d\n", entry_type(dir, "fifo") == -1);
  close(parent);
}

// Opening a FIFO within one process: with no reader a nonblocking writer fails
// ENXIO, a nonblocking reader opens alone, a nonblocking writer then finds it,
// bytes pass, and EOF follows the last writer. O_RDWR never waits, and O_TRUNC
// and O_CREAT change nothing. Blocking opens need a partner in another process.
static void fifo_open_case(const char *dir) {
  const char *fifo = at(0, dir, "fifo");
  if (mkfifo(fifo, 0644) != 0) fail("mkfifo");
  refused_line("open-write-nonblock-alone", open(fifo, O_WRONLY | O_NONBLOCK));
  int reader = open(fifo, O_RDONLY | O_NONBLOCK);
  if (reader < 0) fail("open reader");
  char buffer[16];
  printf("read-before-writer %zd\n", read(reader, buffer, sizeof buffer));
  int writer = open(fifo, O_WRONLY | O_NONBLOCK | O_TRUNC);
  if (writer < 0) fail("open writer");
  printf("getfl reader=%s writer=%s nonblock=%d\n", access_name(fcntl(reader, F_GETFL)),
         access_name(fcntl(writer, F_GETFL)), nonblocking(reader));
  printf("write %zd\n", write(writer, "fifo", 4));
  ssize_t got = read(reader, buffer, sizeof buffer);
  printf("read %zd %.*s\n", got, (int)(got > 0 ? got : 0), buffer);
  refused_line("read-empty", (int)read(reader, buffer, sizeof buffer));
  if (fcntl(reader, F_SETFL, 0) != 0) fail("clear O_NONBLOCK");
  printf("setfl nonblock=%d", nonblocking(reader));
  if (fcntl(reader, F_SETFL, O_NONBLOCK) != 0) fail("set O_NONBLOCK");
  printf(" restored=%d\n", nonblocking(reader));
  close(writer);
  printf("read-after-last-writer %zd\n", read(reader, buffer, sizeof buffer));
  close(reader);
  int both = open(fifo, O_RDWR | O_CREAT, 0600);
  if (both < 0) fail("open O_RDWR");
  printf("rdwr getfl=%s write=%zd", access_name(fcntl(both, F_GETFL)), write(both, "xy", 2));
  got = read(both, buffer, sizeof buffer);
  printf(" read=%zd %.*s\n", got, (int)(got > 0 ? got : 0), buffer);
  struct stat st;
  if (fstat(both, &st) != 0) fail("fstat fifo");
  printf("fstat fifo=%d\n", S_ISFIFO(st.st_mode));
  errno = 0;
  off_t sought = lseek(both, 0, SEEK_SET);
  printf("lseek %lld %s\n", (long long)sought, error_name(errno));
  close(both);
  refused_line("open-creat-excl", open(fifo, O_RDWR | O_CREAT | O_EXCL, 0600));
  refused_line("open-directory", open(fifo, O_RDONLY | O_DIRECTORY));
  kind_line("fifo-unchanged", fifo);
  if (stat(fifo, &st) != 0) fail("stat fifo");
  printf("fifo-size %lld\n", (long long)st.st_size);
}

#ifndef POSIX_MODES_PLAIN
// Every revents bit by name, in this order. wasi-libc defines POLLIN as
// POLLRDNORM and POLLOUT as POLLWRNORM, so a bit prints under its first name
// only, and a bit with no name here prints in hex.
static const struct {
  short bit;
  const char *name;
} poll_bits[] = {
    {POLLIN, "IN"},         {POLLPRI, "PRI"},       {POLLOUT, "OUT"},
    {POLLERR, "ERR"},       {POLLHUP, "HUP"},       {POLLNVAL, "NVAL"},
    {POLLRDNORM, "RDNORM"}, {POLLWRNORM, "WRNORM"},
};

static void poll_line(const char *label, int fd, short events) {
  struct pollfd entry = {.fd = fd, .events = events};
  if (poll(&entry, 1, 0) < 0) fail("poll");
  printf("%s", label);
  int rest = entry.revents;
  const char *separator = " ";
  for (size_t i = 0; i < sizeof poll_bits / sizeof poll_bits[0]; i++) {
    if ((rest & poll_bits[i].bit) == 0) continue;
    printf("%s%s", separator, poll_bits[i].name);
    rest &= ~poll_bits[i].bit;
    separator = "|";
  }
  if (rest != 0) printf("%s0x%x", separator, rest);
  if (entry.revents == 0) printf(" 0");
  printf("\n");
}

static void read_line(const char *label, int fd) {
  char buffer[16];
  errno = 0;
  ssize_t got = read(fd, buffer, sizeof buffer);
  if (got < 0) {
    refused_line(label, (int)got);
    return;
  }
  printf("%s %zd%s%.*s\n", label, got, got ? " " : "", (int)got, buffer);
}

static int open_or_fail(const char *path, int flags, const char *what) {
  int fd = open(path, flags);
  if (fd < 0) fail(what);
  return fd;
}

// A FIFO's peers within one process. A reader polls no hangup before any writer
// came, a hangup once the last writer left, alone once the bytes are read, as
// Linux's pipe_poll reports it, and none while a later writer is open, when a
// read would block rather than end. An unlinked FIFO keeps serving its open
// ends, and a new FIFO at the path is a separate pipe. A writer is writable,
// and in error too once no reader is left, when a write fails EPIPE with
// SIGPIPE ignored.
static void fifo_peers_case(const char *dir) {
  const char *fifo = at(0, dir, "fifo");
  if (mkfifo(fifo, 0644) != 0) fail("mkfifo");
  int reader = open_or_fail(fifo, O_RDONLY | O_NONBLOCK, "open reader");
  poll_line("poll-before-writer", reader, POLLIN);
  int first = open_or_fail(fifo, O_WRONLY | O_NONBLOCK, "open first writer");
  printf("first-write %zd\n", write(first, "a", 1));
  close(first);
  poll_line("poll-after-writer", reader, POLLIN);
  read_line("read-first", reader);
  poll_line("poll-drained", reader, POLLIN);
  read_line("read-no-writer", reader);
  int second = open_or_fail(fifo, O_WRONLY | O_NONBLOCK, "open second writer");
  poll_line("poll-second-writer", reader, POLLIN);
  read_line("read-second-writer", reader);
  int third = open_or_fail(fifo, O_WRONLY | O_NONBLOCK, "open third writer");
  printf("second-write %zd\n", write(second, "b", 1));
  close(second);
  read_line("read-second", reader);
  read_line("read-third-writer", reader);
  poll_line("poll-third-writer", reader, POLLIN);
  if (unlink(fifo) != 0) fail("unlink fifo");
  printf("unlinked-write %zd\n", write(third, "c", 1));
  read_line("read-unlinked", reader);
  if (mkfifo(fifo, 0644) != 0) fail("mkfifo again");
  int fresh = open_or_fail(fifo, O_RDONLY | O_NONBLOCK, "open fresh reader");
  printf("old-write %zd\n", write(third, "d", 1));
  read_line("read-fresh", fresh);
  read_line("read-old", reader);
  close(fresh);
  if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) fail("ignore SIGPIPE");
  poll_line("poll-writer", third, POLLOUT);
  close(reader);
  poll_line("poll-writer-no-reader", third, POLLOUT);
  errno = 0;
  ssize_t written = write(third, "e", 1);
  printf("write-no-reader %zd %s\n", written, error_name(errno));
  close(third);
}

static int open_pty_pair(int *slave, int raw) {
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0 || grantpt(master) != 0 || unlockpt(master) != 0) fail("posix_openpt");
  *slave = open_or_fail(ptsname(master), O_RDWR | O_NOCTTY, "open slave");
  if (!raw) return master;
  struct termios settings;
  if (tcgetattr(*slave, &settings) != 0) fail("tcgetattr");
  cfmakeraw(&settings);
  if (tcsetattr(*slave, TCSANOW, &settings) != 0) fail("tcsetattr");
  return master;
}

static char label_buffer[64];

static const char *labelled(const char *prefix, const char *name) {
  snprintf(label_buffer, sizeof label_buffer, "%s-%s", prefix, name);
  return label_buffer;
}

// Once its master closes, a pty slave is hung up, as Linux's tty_vhangup leaves
// it: input still queued is discarded, every read ends with 0, blocking or not,
// a write fails EIO, and so does every ioctl but TIOCSPGRP, which fails ENOTTY.
static void pty_hangup_mode(const char *prefix, int raw) {
  int slave;
  int master = open_pty_pair(&slave, raw);
  if (write(master, "ab\n", 3) != 3) fail("master write");
  struct pollfd arrival = {.fd = slave, .events = POLLIN};
  if (poll(&arrival, 1, 5000) != 1) fail("slave never became readable");
  close(master);
  read_line(labelled(prefix, "pending-read"), slave);
  read_line(labelled(prefix, "read-again"), slave);
  errno = 0;
  ssize_t written = write(slave, "x", 1);
  printf("%s %zd %s\n", labelled(prefix, "write"), written, error_name(errno));
  struct termios settings;
  refused_line(labelled(prefix, "tcgetattr"), tcgetattr(slave, &settings));
  // Any group: the slave refuses TIOCSPGRP before it reads one.
  refused_line(labelled(prefix, "tcsetpgrp"), tcsetpgrp(slave, 1));
  close(slave);
  master = open_pty_pair(&slave, raw);
  close(master);
  read_line(labelled(prefix, "empty-read"), slave);
  if (fcntl(slave, F_SETFL, O_NONBLOCK) != 0) fail("slave O_NONBLOCK");
  read_line(labelled(prefix, "nonblocking-read"), slave);
  close(slave);
}

static void pty_hangup_case(void) {
  pty_hangup_mode("canonical", 0);
  pty_hangup_mode("raw", 1);
}

// Pseudoterminal hangups as Linux's poll reports them, asking for one direction at a
// time as most programs do. A master is writable before its slave opens; once the slave
// closed it is hung up, readable only while the slave's bytes remain, still writable,
// and a read of the drained master fails EIO (n_tty_poll). A slave whose master closed
// is hung up and in error both ways (hung_up_tty_poll). libc-process.c covers a pipe.
static void poll_hangups_case(void) {
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0 || grantpt(master) != 0 || unlockpt(master) != 0) fail("posix_openpt");
  if (fcntl(master, F_SETFL, O_NONBLOCK) != 0) fail("master O_NONBLOCK");
  poll_line("master-alone-in", master, POLLIN);
  poll_line("master-alone-out", master, POLLOUT);
  int slave = open_or_fail(ptsname(master), O_RDWR | O_NOCTTY, "open slave");
  printf("slave-write %zd\n", write(slave, "ab", 2));
  // The slave's bytes reach the master asynchronously on Linux.
  struct pollfd arrival = {.fd = master, .events = POLLIN};
  if (poll(&arrival, 1, 5000) != 1) fail("master never became readable");
  close(slave);
  poll_line("master-hangup-in", master, POLLIN);
  poll_line("master-hangup-out", master, POLLOUT);
  read_line("master-read", master);
  poll_line("master-drained-in", master, POLLIN);
  read_line("master-read-drained", master);
  close(master);
  master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0 || grantpt(master) != 0 || unlockpt(master) != 0) fail("posix_openpt again");
  slave = open_or_fail(ptsname(master), O_RDWR | O_NOCTTY | O_NONBLOCK, "open second slave");
  close(master);
  poll_line("slave-hangup-in", slave, POLLIN);
  poll_line("slave-hangup-out", slave, POLLOUT);
  close(slave);
}
#endif

// A call that creates its final component finds an existing entry EEXIST even
// behind a trailing slash, where a lookup of the same name says ENOTDIR.
static void create_slash_case(const char *dir) {
  close(create(at(0, dir, "file"), O_EXCL, 0644));
  if (mkdir(at(0, dir, "dir"), 0755) != 0) fail("mkdir dir");
  if (mkfifo(at(0, dir, "fifo"), 0644) != 0) fail("mkfifo fifo");
  if (symlink("missing", at(0, dir, "dangling")) != 0) fail("symlink dangling");
  if (symlink("loop", at(0, dir, "loop")) != 0) fail("symlink loop");
  if (symlink("missing/x", at(0, dir, "deep")) != 0) fail("symlink deep");
  if (mkdir(at(0, dir, "nosearch"), 0755) != 0) fail("mkdir nosearch");
  if (symlink("nosearch/x", at(0, dir, "blocked")) != 0) fail("symlink blocked");
  if (chmod(at(0, dir, "nosearch"), 0644) != 0) fail("chmod nosearch");
  struct stat st;
  refused_line("mkdir-file-slash", mkdir(at(0, dir, "file/"), 0755));
  refused_line("mkdir-fifo-slash", mkdir(at(0, dir, "fifo/"), 0755));
  refused_line("mkdir-dir-slash", mkdir(at(0, dir, "dir/"), 0755));
  refused_line("mkdir-dangling-slash", mkdir(at(0, dir, "dangling/"), 0755));
  refused_line("mkfifo-file-slash", mkfifo(at(0, dir, "file/"), 0644));
  refused_line("mkfifo-fifo-slash", mkfifo(at(0, dir, "fifo/"), 0644));
  refused_line("mkfifo-dangling-slash", mkfifo(at(0, dir, "dangling/"), 0644));
  refused_line("symlink-file-slash", symlink("x", at(0, dir, "file/")));
  refused_line("symlink-dir-slash", symlink("x", at(0, dir, "dir/")));
  refused_line("link-file-slash", link(at(1, dir, "file"), at(0, dir, "file/")));
  refused_line("mkdir-loop-slash", mkdir(at(0, dir, "loop/"), 0755));
  refused_line("mkfifo-loop-slash", mkfifo(at(0, dir, "loop/"), 0644));
  refused_line("symlink-loop-slash", symlink("x", at(0, dir, "loop/")));
  refused_line("mkdir-deep-slash", mkdir(at(0, dir, "deep/"), 0755));
  refused_line("mkfifo-deep-slash", mkfifo(at(0, dir, "deep/"), 0644));
  refused_line("link-deep-slash", link(at(1, dir, "file"), at(0, dir, "deep/")));
  refused_line("mkdir-blocked-slash", mkdir(at(0, dir, "blocked/"), 0755));
  refused_line("mkfifo-blocked-slash", mkfifo(at(0, dir, "blocked/"), 0644));
  refused_line("mkfifo-under-nosearch", mkfifo(at(0, dir, "nosearch/x"), 0644));
  refused_line("mkdir-under-nosearch-slash", mkdir(at(0, dir, "nosearch/x/"), 0755));
  refused_line("mkfifo-new-slash", mkfifo(at(0, dir, "new/"), 0644));
  refused_line("mkdir-new-slash", mkdir(at(0, dir, "new/"), 0755));
  refused_line("mkdir-under-file-slash", mkdir(at(0, dir, "file/sub/"), 0755));
  refused_line("stat-file-slash", stat(at(0, dir, "file/"), &st));
  if (chmod(at(0, dir, "nosearch"), 0755) != 0) fail("unlock nosearch");
}

static void open_line(const char *label, const char *path, int flags) {
  int fd = open(path, flags, 0644);
  if (fd >= 0) close(fd);
  printf("%s %s\n", label, fd >= 0 ? "ok" : error_name(errno));
}

// An open with O_CREAT of a name ending in '/' fails EISDIR once the parents resolve, whatever the
// entry is, and creates nothing; a last component of `.` or `..` is EEXIST under O_EXCL. Without
// O_CREAT the slash follows a final link and needs a directory. symlink and link onto a missing name
// with a trailing slash fail ENOENT, and link reports its source's errors first.
static void open_slash_case(const char *dir) {
  close(create(at(0, dir, "file"), O_EXCL, 0644));
  if (mkdir(at(0, dir, "dir"), 0755) != 0) fail("mkdir dir");
  if (mkfifo(at(0, dir, "fifo"), 0644) != 0) fail("mkfifo fifo");
  if (symlink("file", at(0, dir, "filelink")) != 0) fail("symlink filelink");
  if (symlink("dir", at(0, dir, "dirlink")) != 0) fail("symlink dirlink");
  if (symlink("missing", at(0, dir, "dangling")) != 0) fail("symlink dangling");
  static const char *const names[] = {"file", "dir", "filelink", "dirlink", "dangling", "fifo", "new"};
  static const struct {
    const char *label;
    int flags;
  } opens[] = {
      {"creat", O_CREAT | O_WRONLY},   {"creat-excl", O_CREAT | O_EXCL | O_WRONLY},
      {"creat-rd", O_CREAT | O_RDONLY}, {"rd", O_RDONLY | O_NONBLOCK},
      {"wr", O_WRONLY | O_NONBLOCK},
  };
  char label[64], name[64];
  for (unsigned i = 0; i < sizeof names / sizeof names[0]; i++) {
    snprintf(name, sizeof name, "%s/", names[i]);
    for (unsigned j = 0; j < sizeof opens / sizeof opens[0]; j++) {
      snprintf(label, sizeof label, "%s-%s-slash", opens[j].label, names[i]);
      open_line(label, at(0, dir, name), opens[j].flags);
    }
  }
  // Without a slash too, a directory opened with O_CREAT or for writing is EISDIR.
  static const struct {
    const char *label;
    const char *name;
    int flags;
  } directories[] = {
      {"creat-dir", "dir", O_CREAT | O_WRONLY},
      {"creat-rd-dir", "dir", O_CREAT | O_RDONLY},
      {"creat-excl-dir", "dir", O_CREAT | O_EXCL | O_WRONLY},
      {"wr-dir", "dir", O_WRONLY},
      {"rdwr-dir", "dir", O_RDWR},
      {"rdwr-directory-dir", "dir", O_RDWR | O_DIRECTORY},
      {"wr-dirlink", "dirlink", O_WRONLY},
      {"rd-dir", "dir", O_RDONLY},
      // O_NOFOLLOW finds a final link: O_DIRECTORY refuses it with ENOTDIR, anything else with
      // ELOOP, and a trailing slash follows it.
      {"nofollow-dirlink", "dirlink", O_RDONLY | O_NOFOLLOW},
      {"nofollow-directory-dirlink", "dirlink", O_RDONLY | O_DIRECTORY | O_NOFOLLOW},
      {"nofollow-directory-dangling", "dangling", O_RDONLY | O_DIRECTORY | O_NOFOLLOW},
      {"nofollow-directory-dirlink-slash", "dirlink/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW},
  };
  for (unsigned i = 0; i < sizeof directories / sizeof directories[0]; i++)
    open_line(directories[i].label, at(0, dir, directories[i].name), directories[i].flags);
  // A descriptor's name for a directory refuses the same opens.
  int held = open(at(1, dir, "dir"), O_RDONLY | O_DIRECTORY);
  if (held < 0) fail("open dir");
  char alias[32];
  snprintf(alias, sizeof alias, "/dev/fd/%d", held);
  open_line("wr-devfd-dir", alias, O_WRONLY);
  open_line("creat-devfd-dir", alias, O_CREAT | O_WRONLY);
  open_line("creat-rd-devfd-dir", alias, O_CREAT | O_RDONLY);
  open_line("rd-devfd-dir", alias, O_RDONLY);
  close(held);
  open_line("creat-under-file-slash", at(0, dir, "file/x/"), O_CREAT | O_WRONLY);
  open_line("creat-under-missing-slash", at(0, dir, "missing/x/"), O_CREAT | O_WRONLY);
  // `.` and `..` name a directory that exists, so O_EXCL makes it EEXIST.
  static const struct {
    const char *label;
    const char *name;
  } dots[] = {{"dot", "dir/./"}, {"dotdot", "dir/../"}, {"dot-slashes", "dir/.//"}};
  for (unsigned i = 0; i < sizeof dots / sizeof dots[0]; i++) {
    snprintf(label, sizeof label, "creat-%s", dots[i].label);
    open_line(label, at(0, dir, dots[i].name), O_CREAT | O_WRONLY);
    snprintf(label, sizeof label, "creat-excl-%s", dots[i].label);
    open_line(label, at(0, dir, dots[i].name), O_CREAT | O_EXCL | O_WRONLY);
  }
  static const struct {
    const char *label;
    const char *path;
  } devices[] = {{"devnull", "/dev/null/"}, {"devstdin", "/dev/stdin/"}, {"devfd0", "/dev/fd/0/"}};
  for (unsigned i = 0; i < sizeof devices / sizeof devices[0]; i++) {
    snprintf(label, sizeof label, "creat-%s-slash", devices[i].label);
    open_line(label, devices[i].path, O_CREAT | O_WRONLY);
    snprintf(label, sizeof label, "creat-excl-%s-slash", devices[i].label);
    open_line(label, devices[i].path, O_CREAT | O_EXCL | O_WRONLY);
  }
  refused_line("symlink-new-slash", symlink("x", at(0, dir, "new/")));
  refused_line("link-new-slash", link(at(1, dir, "file"), at(0, dir, "new/")));
  // link looks its source up before the new name.
  static const struct {
    const char *label;
    const char *from;
    const char *to;
  } links[] = {
      {"link-missing-file-slash", "missing", "file/"}, {"link-missing-file", "missing", "file"},
      {"link-missing-new-slash", "missing", "new/"},   {"link-file-slash-new", "file/", "new"},
      {"link-dir-new", "dir", "new"},                  {"link-dir-slash-file", "dir/", "file"},
      {"link-dirlink-slash-new", "dirlink/", "new"},
  };
  for (unsigned i = 0; i < sizeof links / sizeof links[0]; i++)
    refused_line(links[i].label, link(at(1, dir, links[i].from), at(0, dir, links[i].to)));
  struct stat st;
  printf("new-created %d\n", lstat(at(0, dir, "new"), &st) == 0);
  printf("missing-created %d\n", lstat(at(0, dir, "missing"), &st) == 0);
}

// A descriptor's or a stdio stream's name opened with O_CREAT opens what it names, as a shell's
// `echo x > /dev/stderr` does: O_CREAT on an existing name creates nothing, O_EXCL makes it
// EEXIST, and O_TRUNC empties a regular file and leaves a pipe alone.
static void open_devname_case(const char *dir) {
#ifndef __wasi__
  // Waffle runs the program with pipes for stdio. A native runner may pass sockets, which Linux
  // will not open by name (ENXIO), so the native build puts stderr on a pipe first. Both ends stay
  // open on purpose: the open read end keeps writes to stderr from failing EPIPE.
  int pipe_fds[2];
  if (pipe(pipe_fds) != 0 || dup2(pipe_fds[1], 2) < 0) fail("stderr pipe");
#endif
  open_line("creat-trunc-devstderr", "/dev/stderr", O_CREAT | O_TRUNC | O_WRONLY);
  open_line("creat-trunc-devfd2", "/dev/fd/2", O_CREAT | O_TRUNC | O_WRONLY);
  open_line("creat-trunc-procfd2", "/proc/self/fd/2", O_CREAT | O_TRUNC | O_WRONLY);
  open_line("creat-excl-devstderr", "/dev/stderr", O_CREAT | O_EXCL | O_WRONLY);
  open_line("creat-devnull", "/dev/null", O_CREAT | O_TRUNC | O_WRONLY);
  // The stdio and descriptor names are symbolic links, so O_NOFOLLOW finds the link: O_DIRECTORY
  // refuses it with ENOTDIR, O_EXCL with EEXIST and anything else with ELOOP. /dev/null is a device.
  open_line("nofollow-devstderr", "/dev/stderr", O_WRONLY | O_NOFOLLOW);
  open_line("nofollow-devfd2", "/dev/fd/2", O_WRONLY | O_NOFOLLOW);
  open_line("nofollow-procfd2", "/proc/self/fd/2", O_WRONLY | O_NOFOLLOW);
  open_line("nofollow-creat-devstderr", "/dev/stderr", O_CREAT | O_TRUNC | O_WRONLY | O_NOFOLLOW);
  open_line("nofollow-creat-excl-devfd2", "/dev/fd/2", O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW);
  open_line("nofollow-directory-devfd2", "/dev/fd/2", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  open_line("nofollow-devnull", "/dev/null", O_WRONLY | O_NOFOLLOW);
  int held = open(at(0, dir, "file"), O_CREAT | O_EXCL | O_RDWR, 0644);
  if (held < 0) fail("create file");
  if (write(held, "hello", 5) != 5) fail("write file");
  char alias[32];
  snprintf(alias, sizeof alias, "/dev/fd/%d", held);
  struct stat st;
  open_line("creat-devfd-file", alias, O_CREAT | O_WRONLY);
  open_line("nofollow-trunc-devfd-file", alias, O_TRUNC | O_WRONLY | O_NOFOLLOW);
  if (fstat(held, &st) != 0) fail("fstat file");
  printf("creat-devfd-file-size %lld\n", (long long)st.st_size);
  open_line("creat-excl-devfd-file", alias, O_CREAT | O_EXCL | O_WRONLY);
  open_line("creat-trunc-devfd-file", alias, O_CREAT | O_TRUNC | O_WRONLY);
  if (fstat(held, &st) != 0) fail("fstat file");
  printf("creat-trunc-devfd-file-size %lld\n", (long long)st.st_size);
  close(held);
  // O_EXCL finds the name before a directory's EISDIR.
  if (mkdir(at(0, dir, "dir"), 0755) != 0) fail("mkdir dir");
  held = open(path_buffer[0], O_RDONLY | O_DIRECTORY);
  if (held < 0) fail("open dir");
  snprintf(alias, sizeof alias, "/dev/fd/%d", held);
  open_line("creat-excl-devfd-dir", alias, O_CREAT | O_EXCL | O_WRONLY);
  open_line("nofollow-directory-devfd-dir", alias, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  // A trailing slash follows the final link even under O_NOFOLLOW.
  strcat(alias, "/");
  open_line("nofollow-slash-devfd-dir", alias, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  alias[strlen(alias) - 1] = '\0';
  // O_CREAT with O_DIRECTORY is EINVAL before the lookup, on any name.
  open_line("creat-directory-devfd-dir", alias, O_CREAT | O_DIRECTORY);
  open_line("creat-excl-directory-devfd-dir", alias, O_CREAT | O_EXCL | O_DIRECTORY);
  open_line("creat-directory-dir", path_buffer[0], O_CREAT | O_DIRECTORY);
  open_line("creat-directory-missing", at(0, dir, "missing"), O_CREAT | O_DIRECTORY);
  printf("creat-directory-missing-exists %d\n", access(path_buffer[0], F_OK) == 0);
  close(held);
}

// A program linked without Waffle's profile keeps stock Preview 1: no modes to
// change, a fixed 022 umask, and the host's default creation modes, which the
// test reads from the host.
static void plain_case(const char *dir) {
  int fd = create(at(0, dir, "plain"), O_EXCL, 0600);
  int changed = fchmod(fd, 0640);
  printf("plain-fchmod %d %s\n", changed, error_name(errno));
  close(fd);
  changed = chmod(path_buffer[0], 0640);
  printf("plain-chmod %d %s\n", changed, error_name(errno));
  printf("plain-umask %04o %04o\n", (unsigned)umask(077), (unsigned)umask(022));
  struct stat st;
  if (stat(path_buffer[0], &st) != 0) fail("plain stat");
  printf("plain-stat regular=%d blocks=%lld blksize=%lld\n", S_ISREG(st.st_mode),
         (long long)st.st_blocks, (long long)st.st_blksize);
  printf("plain-access %d %d\n", access(path_buffer[0], F_OK),
         faccessat(AT_FDCWD, path_buffer[0], R_OK, AT_EACCESS));
  int nofollow = faccessat(AT_FDCWD, path_buffer[0], F_OK, AT_SYMLINK_NOFOLLOW);
  printf("plain-faccessat-nofollow %d %s\n", nofollow, error_name(errno));
  if (mkdir(at(0, dir, "plain-dir"), 0700) != 0) fail("plain mkdir");
  char name[512];
  snprintf(name, sizeof name, "%s/plain.XXXXXX", dir);
  fd = mkstemp(name);
  printf("plain-mkstemp %d\n", fd >= 0);
  snprintf(name, sizeof name, "%s/plain-dir.XXXXXX", dir);
  printf("plain-mkdtemp %d\n", mkdtemp(name) != NULL);
  printf("plain-uid %u\n", (unsigned)getuid());
  int fifo = mkfifo(at(1, dir, "plain-fifo"), 0600);
  printf("plain-mkfifo %d %s\n", fifo, error_name(errno));
}

#if defined(__wasi__) && !defined(POSIX_MODES_PLAIN)
__attribute__((import_module("runtime_proc"), import_name("spawn")))
extern int32_t waffle_spawn(const char *json, uint32_t length);
__attribute__((import_module("runtime_proc"), import_name("job_of")))
extern int32_t waffle_job_of(int32_t pid);
__attribute__((import_module("runtime_proc"), import_name("wait_job")))
extern int32_t waffle_wait_job(int32_t job, int32_t flags, uint64_t *out);
__attribute__((import_module("runtime_proc"), import_name("exec")))
extern int32_t waffle_exec(const char *json, uint32_t length);
__attribute__((import_module("runtime_fs"), import_name("path_filestat_set_mode")))
extern uint32_t waffle_path_filestat_set_mode(uint32_t fd, const char *path, uint32_t path_len,
                                              uint32_t flags, uint32_t mode);

// Verify scoped preopens (no '/' preopen) preserve relative open/chdir/getcwd without escaping.
static void scoped_cwd_case(const char *scope_dir) {
  char abs_note[256];
  char buf[256];
  char content[16] = {0};
  snprintf(abs_note, sizeof abs_note, "%s/note.txt", scope_dir);
  int fd = open(abs_note, O_RDONLY);
  if (fd < 0) fail("open abs note");
  ssize_t n = read(fd, content, 6);
  close(fd);
  printf("abs-note %zd %s\n", n, content);

  memset(content, 0, sizeof content);
  fd = open("note.txt", O_RDONLY);
  if (fd < 0) fail("open rel note");
  n = read(fd, content, 6);
  close(fd);
  printf("rel-note %zd %s\n", n, content);

  int esc = open("../outside.txt", O_RDONLY);
  printf("escape-open %d\n", esc < 0);

  if (chdir("sub") != 0) fail("chdir sub");
  if (!getcwd(buf, sizeof buf)) fail("getcwd sub");
  char expected[256];
  snprintf(expected, sizeof expected, "%s/sub", scope_dir);
  printf("scoped-chdir %d\n", strcmp(buf, expected) == 0);

  memset(content, 0, sizeof content);
  fd = open("leaf.txt", O_RDONLY);
  if (fd < 0) fail("open leaf");
  n = read(fd, content, 4);
  close(fd);
  printf("scoped-leaf %zd %s\n", n, content);

  int esc_chdir = chdir("../..");
  printf("escape-chdir %d\n", esc_chdir < 0);
}

// Verify exported __wasilibc_find_relpath returns a real preopen fd (>= 0), never AT_FDCWD (-2),
// and tracks live kernel chdir and directory renames for direct callers like coreutils mkdir -m.
static void find_relpath_case(const char *dir) {
  if (chdir(dir) != 0) fail("chdir dir");
  if (mkdir("rel", 0755) != 0) fail("mkdir rel");
  if (chdir("rel") != 0) fail("chdir rel");
  if (mkdir("child", 0755) != 0) fail("mkdir child");
  if (rename(at(0, dir, "rel"), at(1, dir, "moved")) != 0) fail("rename rel");
  char rel_buf[256];
  char *rel_ptr = rel_buf;
  const char *abs_prefix = NULL;
  int fd = __wasilibc_find_relpath("child", &abs_prefix, &rel_ptr, sizeof rel_buf);
  printf("find-relpath-fd-nonneg %d\n", fd >= 0);
  if (fd < 0) fail("find_relpath child");
  uint32_t err = waffle_path_filestat_set_mode((uint32_t)fd, rel_ptr, (uint32_t)strlen(rel_ptr),
                                               0, 0700);
  printf("find-relpath-chmod %u\n", err);
  struct stat st;
  if (stat("child", &st) != 0) fail("stat child");
  printf("find-relpath-mode %04o\n", (unsigned)(st.st_mode & 0777));
}

// A request running this program as `report-umask DIR LABEL [MASK THEN NEXT]`, sharing
// stdout. Requests carry no umask: a child starts with its parent's live mask. Exec requests
// carry no job and list the root preopen, which exec otherwise closes.
static int reporter_request(char *json, size_t size, const char *executable, const char *self,
                            const char *dir, const char *label, const char *then, int spawn) {
  return snprintf(json, size,
                  "{\"executable\":\"%s\",\"argv\":[\"%s\",\"report-umask\",\"%s\",\"%s\"%s],"
                  "\"env\":{},\"cwd\":\"/\",%s"
                  "\"fds\":[{\"child\":1,\"parent\":1},{\"child\":2,\"parent\":2}%s]}",
                  executable, self, dir, label, then, spawn ? "\"job\":-1," : "",
                  spawn ? "" : ",{\"child\":3,\"parent\":3}");
}

// Spawns a reporter and waits for it. `then` adds `,"MASK","spawn","LABEL"` or the exec form.
static void spawn_reporter(const char *self, const char *dir, const char *label,
                           const char *then) {
  char json[1536];
  int length = reporter_request(json, sizeof json, self, self, dir, label, then, 1);
  fflush(stdout);
  int32_t pid = waffle_spawn(json, (uint32_t)length);
  if (pid <= 0) {
    printf("FAIL spawn %d\n", pid);
    exit(1);
  }
  uint64_t status = 1;
  int32_t job = waffle_job_of(pid);
  while (waffle_wait_job(job, 0, &status) == -27) {
  }
  if (status != 0) {
    printf("FAIL child status %llu\n", (unsigned long long)status);
    exit(1);
  }
}

// The filesystem kernel keeps one live umask per process. A spawned child starts with its
// parent's live mask, exec keeps it, and a failed exec leaves it alone.
static void spawn_umask_case(const char *self, const char *dir) {
  report_umask(dir, "parent-initial");
  umask(027);
  spawn_reporter(self, dir, "child-inherits-027", "");
  spawn_reporter(self, dir, "child-before-077", ",\"077\",\"spawn\",\"grandchild-inherits-077\"");
  spawn_reporter(self, dir, "exec-source-before-007", ",\"007\",\"exec\",\"exec-keeps-007\"");
  umask(037);
  char json[1536];
  int length =
      reporter_request(json, sizeof json, "/bin/missing", self, dir, "never", "", 0);
  fflush(stdout);
  int32_t failed = waffle_exec(json, (uint32_t)length);
  printf("failed-exec %d\n", failed < 0);
  report_umask(dir, "after-failed-exec");
}

// After reporting, set the umask to MASK (octal), then spawn or exec this program as one more
// reporter.
static void report_then(const char *self, const char *dir, const char *mask, const char *then,
                        const char *label) {
  umask((mode_t)strtoul(mask, NULL, 8));
  if (strcmp(then, "spawn") == 0) {
    spawn_reporter(self, dir, label, "");
    return;
  }
  char json[1536];
  int length = reporter_request(json, sizeof json, self, self, dir, label, "", 0);
  fflush(stdout);
  int32_t result = waffle_exec(json, (uint32_t)length);
  printf("FAIL exec %d\n", result);
  exit(1);
}
#endif

#ifndef POSIX_MODES_PLAIN
static void cwd_case(const char *dir) {
  char base[256];
  if (chdir(dir) != 0) fail("chdir dir");
  if (!getcwd(base, sizeof base)) fail("getcwd dir");
  if (mkdir("sub", 0755) != 0) fail("mkdir sub");
  int fd = create("sub/note.txt", O_EXCL, 0644);
  if (write(fd, "ok", 2) != 2) fail("write note");
  close(fd);
  int dir_fd = open(".", O_RDONLY | O_DIRECTORY);
  if (dir_fd < 0) fail("open dir");
  if (chdir("sub") != 0) fail("chdir sub");
  char expected[384];
  char buf[384];
  snprintf(expected, sizeof expected, "%s/sub", base);
  if (!getcwd(buf, sizeof buf)) fail("getcwd sub");
  printf("chdir-sub %d\n", strcmp(buf, expected) == 0);
  // Inode-pinned cwd survives renaming the directory itself.
  snprintf(expected, sizeof expected, "%s/renamed", base);
  if (rename(at(0, base, "sub"), expected) != 0) fail("rename sub");
  if (!getcwd(buf, sizeof buf)) fail("getcwd renamed");
  printf("getcwd-after-rename %d\n", strcmp(buf, expected) == 0);
  int note = open("note.txt", O_RDONLY);
  if (note < 0) fail("open rel after rename");
  char content[8] = {0};
  ssize_t n = read(note, content, 2);
  close(note);
  printf("rel-after-rename %zd %s\n", n, content);
  // fchdir restores the original directory by open descriptor.
  if (fchdir(dir_fd) != 0) fail("fchdir dir");
  close(dir_fd);
  if (!getcwd(buf, sizeof buf)) fail("getcwd restored");
  printf("fchdir-dir %d\n", strcmp(buf, base) == 0);
  int file_fd = open("renamed/note.txt", O_RDONLY);
  if (file_fd < 0) fail("open note");
  int notdir = fchdir(file_fd);
  printf("fchdir-file %d %s\n", notdir, error_name(errno));
  close(file_fd);
  int badfd = fchdir(9999);
  printf("fchdir-badfd %d %s\n", badfd, error_name(errno));
  int missing = chdir("does-not-exist");
  printf("chdir-missing %d %s\n", missing, error_name(errno));
  char tiny[1];
  char *short_res = getcwd(tiny, sizeof tiny);
  printf("getcwd-tiny %d %s\n", short_res == NULL, error_name(errno));
}
#endif

#ifndef POSIX_MODES_PLAIN
static const char *entry_type_name(int type) {
  switch (type) {
  case DT_REG:
    return "reg";
  case DT_FIFO:
    return "fifo";
  case DT_SOCK:
    return "sock";
  case DT_UNKNOWN:
    return "unknown";
  default:
    return "other";
  }
}

// How readdir and lstat name a regular file, a FIFO and a bound Unix socket side by side.
static void readdir_types_case(const char *dir) {
  int file = open(at(0, dir, "file"), O_CREAT | O_WRONLY, 0644);
  if (file < 0) fail("create file");
  close(file);
  if (mkfifo(at(0, dir, "fifo"), 0644) != 0) fail("mkfifo");
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  snprintf(address.sun_path, sizeof address.sun_path, "%s/sock", dir);
  int sock = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) fail("socket");
  if (bind(sock, (struct sockaddr *)&address, sizeof address) != 0) fail("bind");
  printf("readdir-types file=%s fifo=%s sock=%s\n", entry_type_name(entry_type(dir, "file")),
         entry_type_name(entry_type(dir, "fifo")), entry_type_name(entry_type(dir, "sock")));
  struct stat fifo_st, sock_st;
  if (lstat(at(0, dir, "fifo"), &fifo_st) != 0) fail("lstat fifo");
  if (lstat(address.sun_path, &sock_st) != 0) fail("lstat sock");
  printf("readdir-types-lstat fifo=%d sock=%d\n", S_ISFIFO(fifo_st.st_mode), S_ISSOCK(sock_st.st_mode));
  close(sock);
}
#endif

// The glibc and musl dev_t layout, decoded here because wasi-libc installs no <sys/sysmacros.h>.
static unsigned device_major(dev_t d) {
  return (unsigned)(((d >> 32) & 0xfffff000u) | ((d >> 8) & 0xfffu));
}
static unsigned device_minor(dev_t d) {
  return (unsigned)(((d >> 12) & 0xffffff00u) | (d & 0xffu));
}

// Each character device's number, as Linux's devices.txt assigns it. GNU cmp and diff treat two
// character devices with equal st_rdev as one file, so every device needs its own number.
static void device_numbers_case(void) {
  static const char *const names[] = {"null", "zero", "full", "random", "urandom", "tty", "ptmx"};
  for (size_t i = 0; i < sizeof names / sizeof *names; i++) {
    char path[32];
    snprintf(path, sizeof path, "/dev/%s", names[i]);
    struct stat st;
    if (stat(path, &st) != 0) {
      printf("dev-%s %s\n", names[i], error_name(errno));
      continue;
    }
    printf("dev-%s %u:%u\n", names[i], device_major(st.st_rdev), device_minor(st.st_rdev));
  }
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: posix-modes CASE DIR [LABEL]\n");
    return 2;
  }
  const char *mode = argv[1], *dir = argv[2];
  if (strcmp(mode, "chmod") == 0) chmod_case(dir);
  else if (strcmp(mode, "umask") == 0) umask_case(dir);
  else if (strcmp(mode, "mkstemp") == 0) mkstemp_case(dir);
  else if (strcmp(mode, "identity") == 0) identity_case(dir);
  else if (strcmp(mode, "principal") == 0) principal_case();
  else if (strcmp(mode, "access") == 0) access_case(dir);
  else if (strcmp(mode, "access-once") == 0) access_once_case(dir);
  else if (strcmp(mode, "stat-blocks") == 0) stat_blocks_case(dir);
  else if (strcmp(mode, "mkstemp-once") == 0) mkstemp_once_case(dir);
  else if (strcmp(mode, "fifo") == 0) fifo_case(dir);
  else if (strcmp(mode, "fifo-open") == 0) fifo_open_case(dir);
  else if (strcmp(mode, "create-slash") == 0) create_slash_case(dir);
  else if (strcmp(mode, "open-slash") == 0) open_slash_case(dir);
  else if (strcmp(mode, "open-devname") == 0) open_devname_case(dir);
  else if (strcmp(mode, "device-numbers") == 0) device_numbers_case();
  else if (strcmp(mode, "plain") == 0) plain_case(dir);
#ifndef POSIX_MODES_PLAIN
  else if (strcmp(mode, "cwd") == 0) cwd_case(dir);
  else if (strcmp(mode, "fifo-peers") == 0) fifo_peers_case(dir);
  else if (strcmp(mode, "poll-hangups") == 0) poll_hangups_case();
  else if (strcmp(mode, "pty-hangup") == 0) pty_hangup_case();
  else if (strcmp(mode, "readdir-types") == 0) readdir_types_case(dir);
#endif
  else if (strcmp(mode, "report-umask") == 0 && argc == 4) report_umask(dir, argv[3]);
#if defined(__wasi__) && !defined(POSIX_MODES_PLAIN)
  else if (strcmp(mode, "report-umask") == 0 && argc == 7) {
    report_umask(dir, argv[3]);
    report_then(argv[0], dir, argv[4], argv[5], argv[6]);
  } else if (strcmp(mode, "spawn-umask") == 0) spawn_umask_case(argv[0], dir);
  else if (strcmp(mode, "scoped-cwd") == 0) scoped_cwd_case(dir);
  else if (strcmp(mode, "find-relpath") == 0) find_relpath_case(dir);
#endif
  else {
    fprintf(stderr, "unknown case %s\n", mode);
    return 2;
  }
  return 0;
}
