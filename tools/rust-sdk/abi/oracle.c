#define _GNU_SOURCE
#ifndef __wasip1__
#error "The Waffle ABI requires the Preview 1 C sysroot"
#endif

#if defined(RUST_ATOMICS) != defined(__wasm_atomics__)
#error "Mismatched C and Rust thread profiles"
#endif

#include <sys/stat.h>
#include <sys/file.h>
#include <sys/uio.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <pty.h>
#include <unistd.h>
#include <fcntl.h>
#include <limits.h>
#include <dirent.h>
#include <errno.h>
#include <time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pwd.h>
#include <poll.h>
#include <sched.h>
#include <sys/wait.h>
#include <signal.h>
#include <pthread.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <sys/un.h>
#include <netdb.h>
#include <sys/time.h>
#include <arpa/inet.h>
#include <netinet/tcp.h>
#include <sys/select.h>
#include <spawn.h>
#include <stddef.h>
#include <stdint.h>

struct fact {
  const char *expression;
  uintptr_t value;
};

#define CHECK_TYPE(item, type)                                                                     \
  _Static_assert(__builtin_types_compatible_p(__typeof__(item), type), #item " differs "           \
                                                                             "from " #type)
#include "facts.h"

void check_value(size_t i, uint32_t actual) {
  if (facts[i].value == actual)
    return;
  fprintf(stderr, "%s differs, C %u, Rust %u\n", facts[i].expression, (unsigned)facts[i].value,
          (unsigned)actual);
  exit(EXIT_FAILURE);
}

_Static_assert((uintptr_t)SIG_DFL == 0, "default disposition");
_Static_assert((uintptr_t)SIG_IGN == UINTPTR_MAX - 1, "ignored disposition");
_Static_assert((uintptr_t)SIG_ERR == UINTPTR_MAX, "invalid disposition");

int check_disposition(sighandler_t handler) {
  switch ((uintptr_t)handler) {
  case (uintptr_t)SIG_DFL:
    return 0;
  case (uintptr_t)SIG_IGN:
    return 1;
  case (uintptr_t)SIG_ERR:
    return -1;
  default:
    return 2;
  }
}

_Bool check_action(int sig, sighandler_t expected) {
  struct sigaction current;
  return sigaction(sig, NULL, &current) == 0 && current.sa_handler == expected;
}

_Bool check_invalid(void) {
  errno = EBUSY;
  return signal(0, SIG_IGN) == SIG_ERR && errno == EINVAL;
}

_Bool check_info(int sig, void (*handler)(int, siginfo_t *, void *)) {
  struct sigaction installed;
  if (sigaction(sig, NULL, &installed))
    return 0;
  if (installed.sa_sigaction != handler || !(installed.sa_flags & SA_SIGINFO))
    return 0;
  if (!(installed.sa_flags & SA_RESTART) || sigismember(&installed.sa_mask, SIGUSR1) != 1)
    return 0;
  errno = EBUSY;
  return raise(sig) == 0 && errno == EBUSY;
}

sighandler_t ignore(int sig) { return signal(sig, SIG_IGN); }

_Bool check_startup(int *err, char **env, clockid_t monotonic, clockid_t realtime) {
  return err == &errno && env == environ && monotonic == CLOCK_MONOTONIC &&
         realtime == CLOCK_REALTIME;
}

_Bool check_status(int s, _Bool exited, _Bool signaled, _Bool stopped, _Bool continued, int code,
                   int term, int stop, _Bool core) {
  return WIFEXITED(s) == exited && WIFSIGNALED(s) == signaled && WIFSTOPPED(s) == stopped &&
         WIFCONTINUED(s) == continued && WEXITSTATUS(s) == code && WTERMSIG(s) == term &&
         WSTOPSIG(s) == stop && !!WCOREDUMP(s) == core;
}

mode_t file_type(mode_t mode) {
  if (S_ISREG(mode))
    return S_IFREG;
  if (S_ISDIR(mode))
    return S_IFDIR;
  if (S_ISCHR(mode))
    return S_IFCHR;
  if (S_ISBLK(mode))
    return S_IFBLK;
  if (S_ISFIFO(mode))
    return S_IFIFO;
  if (S_ISLNK(mode))
    return S_IFLNK;
  if (S_ISSOCK(mode))
    return S_IFSOCK;
  return 0;
}

_Bool check_set(fd_set *set, int low, int high) {
  if (FD_ISSET(low, set) || !FD_ISSET(high, set))
    return 0;
  FD_CLR(high, set);
  FD_SET(low, set);
  return 1;
}

void fail(unsigned line, const char *file, size_t len) {
  fprintf(stderr, "%.*s line %u, errno %d\n", (int)len, file, line, errno);
  exit(EXIT_FAILURE);
}

void passed(void) { puts("waffle-libc-abi ok"); }

_Bool check_file(int fd, const struct stat *rust, off_t position, time_t modified) {
  struct stat c;
  if (fstat(fd, &c) || lseek(fd, 0, SEEK_CUR) != position)
    return 0;
  if (c.st_mtim.tv_sec != modified || c.st_mtim.tv_nsec != rust->st_mtim.tv_nsec)
    return 0;
  return c.st_mode == rust->st_mode && c.st_size == rust->st_size && c.st_dev == rust->st_dev &&
         c.st_ino == rust->st_ino && c.st_nlink == rust->st_nlink && c.st_rdev == rust->st_rdev;
}

_Bool check_fd(int fd, int flags) { return fcntl(fd, F_GETFD) == flags; }

_Bool check_attributes(const pthread_attr_t *attr, size_t expected) {
  size_t actual;
  return pthread_attr_getstacksize(attr, &actual) == 0 && actual == expected;
}

_Bool check_timeout(int fd, time_t sec, suseconds_t usec) {
  struct timeval actual;
  socklen_t len = sizeof(actual);
  if (getsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &actual, &len))
    return 0;
  return len == sizeof(actual) && actual.tv_sec == sec && actual.tv_usec == usec;
}

_Bool consume(int fd, const unsigned char *expected, size_t len) {
  unsigned char bytes[32];
  if (len > sizeof(bytes))
    return 0;
  if (recv(fd, bytes, len, MSG_DONTWAIT) != (ssize_t)len)
    return 0;
  return !memcmp(bytes, expected, len);
}
