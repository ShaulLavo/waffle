// The fork child runs to handback before the parent resumes on Waffle.
#define _GNU_SOURCE
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include "libc-fixture.h"

static const char self[] = "/proc/self/comm";

static void expect_name(int fd, const char *expected) {
  char name[32];
  ssize_t n = pread(fd, name, sizeof name, 0);
  if (n != (ssize_t)strlen(expected) || memcmp(name, expected, n)) {
    say("comm expected %s got %zd bytes: %.*s\n", expected, n, n > 0 ? (int)n : 0, name);
    _exit(1);
  }
}

static void refused(int fd, int error) {
  errno = 0;
  check(write(fd, "other", 5) == -1 && errno == error, "refuse other comm");
  errno = 0;
  check(write(fd, "", 0) == -1 && errno == error, "refuse empty write to other comm");
}

static void child_main(int inherited) {
  refused(inherited, EINVAL);
  int fd = open(self, O_RDWR | O_TRUNC);
  check(fd >= 0, "open self comm");
  expect_name(fd, "parent\n");
  check(ftruncate(fd, 7) == 0, "ftruncate comm");
  struct stat st;
  check(fstat(fd, &st) == 0 && st.st_size == 0, "comm size after ftruncate");
  check(truncate(self, 0) == 0, "truncate comm");
  expect_name(fd, "parent\n");
  struct iovec empty = {.iov_base = "", .iov_len = 0};
  check(writev(fd, &empty, 1) == 0, "empty writev");
  expect_name(fd, "parent\n");
  check(write(fd, "", 0) == 0, "clear self comm");
  expect_name(fd, "\n");
  say("empty live EINVAL self cleared\n");
  check(write(fd, "short\0tail", 10) == 10, "embedded NUL");
  expect_name(fd, "short\n");
  say("live EINVAL short\n");
  char path[64];
  snprintf(path, sizeof path, "/proc/%d/comm", (int)getpid());
  int own = open(path, O_WRONLY);
  check(own >= 0, "open numeric comm");
  check(write(own, "0123456789abcdefghi", 19) == 19, "long comm");
  expect_name(fd, "0123456789abcde\n");
  check(close(own) == 0 && close(fd) == 0, "close own comm");
  _exit(3);
}

int main(void) {
  int parent = open(self, O_RDWR);
  check(parent >= 0, "open parent comm");
  char path[64];
  snprintf(path, sizeof path, "/proc/self/fd/%d", parent);
  int alias = open(path, O_WRONLY);
  check(alias >= 0 && write(alias, "parent", 6) == 6, "write through fd link");
  check(close(alias) == 0, "close fd link");
  expect_name(parent, "parent\n");
#ifdef __linux__
  // Linux 6.8 makes a zombie's comm root-owned. Hold the child alive until
  // the parent opens it. Parent exit also releases the child through EOF.
  int gate[2];
  check(pipe(gate) == 0, "create comm gate");
#endif
  pid_t child = fork();
  if (!child) {
#ifdef __linux__
    char byte;
    check(close(gate[1]) == 0 && read(gate[0], &byte, 1) == 0, "wait for comm open");
    check(close(gate[0]) == 0, "close comm reader");
#endif
    child_main(parent);
  }
  check(child > 0, "fork");
#ifdef __linux__
  snprintf(path, sizeof path, "/proc/%d/comm", (int)child);
  int held = open(path, O_RDWR);
  check(held >= 0, "open live child comm");
  check(close(gate[0]) == 0 && close(gate[1]) == 0, "release child");
#endif
  siginfo_t info = {0};
  check(waitid(P_PID, (id_t)child, &info, WEXITED | WNOWAIT) == 0, "peek child");
  expect_name(parent, "parent\n");
#ifdef __linux__
  int fresh = open(path, O_RDONLY);
  check(fresh >= 0, "open zombie comm for reading");
  expect_name(fresh, "0123456789abcde\n");
  check(close(fresh) == 0, "close zombie reader");
#else
  snprintf(path, sizeof path, "/proc/%d/comm", (int)child);
  int held = open(path, O_RDWR);
  check(held >= 0, "open zombie comm");
#endif
  refused(held, EINVAL);
  expect_name(held, "0123456789abcde\n");
  say("zombie EINVAL 0123456789abcde\n");
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 3,
        "reap child");
  refused(held, ESRCH);
  say("empty reaped ESRCH\n");
  check(open(path, O_RDONLY) < 0 && errno == ENOENT, "reaped path");
  expect_name(parent, "parent\n");
  check(close(held) == 0 && close(parent) == 0, "close comm");
  say("reaped ESRCH ENOENT\n");
  return 0;
}
