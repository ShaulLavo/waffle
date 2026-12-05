// Linux-compatible libc calls in the shared wasi-libc: an open with access
// mode 0, the group database, syslog, tzset and the chown family. Built
// natively and against the patched sysroot; both builds print the same lines
// (libc-posix-wiring.expected). Only the principal's ids and the syslog
// daemon differ between the two, and those spots say so.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>

#ifdef __wasi__
#include <wasi/api.h>
// Waffle's single principal. Natively the test runs as whoever runs it.
static gid_t principal_gid(void) { return 1000; }
static uid_t principal_uid(void) { return 1000; }
#else
static gid_t principal_gid(void) { return getgid(); }
static uid_t principal_uid(void) { return getuid(); }
#endif

static void say(const char *format, ...) {
  char line[512];
  va_list args;
  va_start(args, format);
  int length = vsnprintf(line, sizeof line, format, args);
  va_end(args);
  if (length > 0 && write(1, line, (size_t)length) != length)
    _exit(90);
}

static void check(int ok, const char *what) {
  if (ok)
    return;
  say("FAILED %s (errno %d)\n", what, errno);
  exit(1);
}

static const char *error_name(int error) {
  switch (error) {
  case 0:
    return "ok";
  case EBADF:
    return "EBADF";
  case EINVAL:
    return "EINVAL";
  case ENOENT:
    return "ENOENT";
  case EPERM:
    return "EPERM";
  case ERANGE:
    return "ERANGE";
  default:
    return "other";
  }
}

// Prints a call's result as "ok" or its errno name.
static void result(const char *what, int status) {
  say("%s: %s\n", what, status == 0 ? "ok" : error_name(errno));
}

static void put_file(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  check(fd >= 0, path);
  check(write(fd, text, strlen(text)) == (ssize_t)strlen(text), "write");
  check(close(fd) == 0, "close");
}

static int compare_names(const void *a, const void *b) {
  return strcmp(*(char *const *)a, *(char *const *)b);
}

static int is_directory(int dirfd, const char *name) {
  struct stat info;
  check(fstatat(dirfd, name, &info, AT_SYMLINK_NOFOLLOW) == 0, name);
  return S_ISDIR(info.st_mode);
}

// Reads the directory's entries, sorted, skipping "." and "..".
static int read_names(DIR *dir, char *names[], int room) {
  int count = 0;
  struct dirent *entry;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0)
      continue;
    check(count < room, "directory fits");
    names[count++] = strdup(entry->d_name);
  }
  qsort(names, (size_t)count, sizeof names[0], compare_names);
  return count;
}

// Walks a tree the way toybox's dirtree does: each level opens the next
// with openat(dirfd, name, O_CLOEXEC) and no access mode bits, as Linux code
// written for O_RDONLY == 0 does.
static void walk(int dirfd, const char *prefix) {
  DIR *dir = fdopendir(dirfd);
  check(dir != NULL, "fdopendir");
  char *names[16];
  int count = read_names(dir, names, 16);
  for (int i = 0; i < count; i++) {
    char path[256];
    snprintf(path, sizeof path, "%s/%s", prefix, names[i]);
    int directory = is_directory(dirfd, names[i]);
    say("walk %s%s\n", path, directory ? "/" : "");
    if (directory) {
      int child = openat(dirfd, names[i], O_CLOEXEC);
      check(child >= 0, "openat with access mode 0");
      walk(child, path);
    }
    free(names[i]);
  }
  check(closedir(dir) == 0, "closedir");
}

static void access_mode_zero(void) {
  check(mkdir("tree", 0755) == 0, "mkdir tree");
  check(mkdir("tree/a", 0755) == 0, "mkdir tree/a");
  check(mkdir("tree/a/b", 0755) == 0, "mkdir tree/a/b");
  check(mkdir("tree/c", 0755) == 0, "mkdir tree/c");
  put_file("tree/a/b/deep", "deep\n");
  put_file("tree/a/one", "one\n");
  put_file("tree/two", "two\n");

  int fd = open("tree/a/one", 0);
  check(fd >= 0, "open with access mode 0");
  char text[16] = {0};
  check(read(fd, text, sizeof text - 1) == 4, "read");
  say("open mode 0 reads: %s", text);
  errno = 0;
  ssize_t wrote = write(fd, "x", 1);
  say("open mode 0 write: %zd %s\n", wrote, error_name(errno));
  say("open mode 0 F_GETFL is O_RDONLY: %d\n",
      (fcntl(fd, F_GETFL) & O_ACCMODE) == O_RDONLY);
  check(close(fd) == 0, "close");

  int root = open("tree", O_DIRECTORY);
  check(root >= 0, "open directory with access mode 0");
  walk(root, "tree");
}

static void groups(void) {
  gid_t gid = principal_gid();
  struct group *group = getgrgid(gid);
  check(group != NULL, "getgrgid");
  char name[64];
  snprintf(name, sizeof name, "%s", group->gr_name);
  struct group *by_name = getgrnam(name);
  say("getgrnam(getgrgid(gid)->gr_name) has gid: %d\n",
      by_name != NULL && by_name->gr_gid == gid);
  say("getgrnam(missing): %s\n",
      getgrnam("waffle-no-such-group") == NULL ? "null" : "found");
  say("getgrgid(missing): %s\n",
      getgrgid((gid_t)0x7fff0001) == NULL ? "null" : "found");

  struct group storage;
  struct group *found = NULL;
  char buffer[256];
  int error = getgrgid_r(gid, &storage, buffer, sizeof buffer, &found);
  say("getgrgid_r: %s same name %d\n", error_name(error),
      found == &storage && strcmp(storage.gr_name, name) == 0);
  error = getgrnam_r(name, &storage, buffer, sizeof buffer, &found);
  say("getgrnam_r: %s same gid %d\n", error_name(error),
      found == &storage && storage.gr_gid == gid);
  error = getgrgid_r(gid, &storage, buffer, 1, &found);
  say("getgrgid_r small buffer: %s null %d\n", error_name(error),
      found == NULL);
  error = getgrnam_r("waffle-no-such-group", &storage, buffer, sizeof buffer,
                     &found);
  say("getgrnam_r(missing): %s null %d\n", error_name(error), found == NULL);

  gid_t list[64];
  int count = 0;
  say("getgrouplist into no room: %d\n", getgrouplist(name, gid, list, &count));
  count = 64;
  int listed = getgrouplist(name, gid, list, &count);
  say("getgrouplist lists the base group first: %d\n",
      listed >= 1 && listed == count && list[0] == gid);

  setgrent();
  int seen = 0;
  while ((group = getgrent()) != NULL)
    seen |= group->gr_gid == gid;
  endgrent();
  say("getgrent finds the group: %d\n", seen);

  gid_t one = gid;
  errno = 0;
  result("setgroups", setgroups(1, &one));
  errno = 0;
  result("initgroups", initgroups(name, gid));
}

static void timezone_utc(void) {
  // Waffle's libc only has UTC; natively TZ=UTC0 selects the same zone.
  check(setenv("TZ", "UTC0", 1) == 0, "setenv");
  tzset();
  say("tzname: %s daylight %d timezone %ld\n", tzname[0], daylight, timezone);
  time_t epoch = 0;
  struct tm local;
  check(localtime_r(&epoch, &local) != NULL, "localtime_r");
  char text[64];
  strftime(text, sizeof text, "%Y-%m-%d %H:%M:%S %Z", &local);
  say("localtime(0): %s\n", text);
}

static void ownership(void) {
  put_file("owned", "owned\n");
  check(symlink("owned", "owned-link") == 0, "symlink");
  uid_t uid = principal_uid();
  gid_t gid = principal_gid();
  result("chown unchanged", chown("owned", (uid_t)-1, (gid_t)-1));
  result("chown to own ids", chown("owned", uid, gid));
  result("lchown to own ids", lchown("owned-link", uid, gid));
  result("fchownat nofollow", fchownat(AT_FDCWD, "owned-link", (uid_t)-1,
                                       gid, AT_SYMLINK_NOFOLLOW));
  result("chown to another uid", chown("owned", 4242, (gid_t)-1));
  result("chown to another gid", chown("owned", (uid_t)-1, 4242));
  result("chown missing", chown("missing", (uid_t)-1, (gid_t)-1));
  int fd = open("owned", O_RDONLY);
  check(fd >= 0, "open owned");
  result("fchown to own ids", fchown(fd, uid, gid));
  result("fchown to another uid", fchown(fd, 4242, (gid_t)-1));
  check(close(fd) == 0, "close");
  result("fchown closed", fchown(fd, (uid_t)-1, (gid_t)-1));
}

static void system_log(void) {
  int old = setlogmask(LOG_UPTO(LOG_ERR));
  say("setlogmask default: %d\n", old == 0xff);
  say("setlogmask current: %d\n", setlogmask(0) == LOG_UPTO(LOG_ERR));
  openlog("posix-wiring", LOG_PERROR, LOG_USER);
  // Masked: nothing reaches stderr or a daemon.
  syslog(LOG_DEBUG, "masked %d", 1);
#ifdef __wasi__
  // Waffle has no syslog daemon. Natively this would also reach the host's
  // log, so only the Waffle build sends a message; LOG_PERROR copies it to
  // stderr, which is captured here.
  int capture = open("syslog-stderr", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  check(capture >= 0, "open capture");
  check(__wasi_fd_renumber(capture, 2) == 0, "renumber");
  errno = ENOENT;
  syslog(LOG_ERR, "error %d: %m", 7);
  int in = open("syslog-stderr", O_RDONLY);
  check(in >= 0, "open captured");
  char text[128] = {0};
  check(read(in, text, sizeof text - 1) > 0, "read captured");
  say("syslog LOG_PERROR: %s", text);
#else
  say("syslog LOG_PERROR: posix-wiring: error 7: %s\n", strerror(ENOENT));
#endif
  closelog();
}

int main(void) {
  check(mkdir("posix-wiring.d", 0755) == 0, "mkdir scratch");
  check(chdir("posix-wiring.d") == 0, "chdir scratch");
  access_mode_zero();
  groups();
  timezone_utc();
  ownership();
  system_log();
  say("done\n");
  return 0;
}
