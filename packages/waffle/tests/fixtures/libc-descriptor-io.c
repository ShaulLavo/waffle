// Descriptor operations a host must serve for an unmodified program: paths
// opened under the working directory, regular-file and pipe I/O, status
// flags, poll over a file and a pipe together, renumbering and close. Built
// natively and against the patched sysroot; both builds print the same lines
// (libc-descriptor-io.expected).
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "libc-fixture.h"

#ifdef __wasi__
#include <wasi/api.h>
#endif

enum { RENUMBER_TARGET = 20, NO_WAIT = 0, SHORT_WAIT_MS = 10 };

static const char *error_name(int error) {
  switch (error) {
  case EBADF:
    return "EBADF";
  case EEXIST:
    return "EEXIST";
  case ENOENT:
    return "ENOENT";
  case ENOTDIR:
    return "ENOTDIR";
  default:
    return "other";
  }
}

static void failed_open(const char *what, const char *path, int flags) {
  int fd = open(path, flags, 0644);
  say("%s: %d %s\n", what, fd, fd < 0 ? error_name(errno) : "opened");
  if (fd >= 0)
    close(fd);
}

static void read_back(const char *what, int fd) {
  char text[32] = {0};
  check(lseek(fd, 0, SEEK_SET) == 0, "lseek to the start");
  ssize_t count = read(fd, text, sizeof text - 1);
  say("%s: %zd \"%s\"\n", what, count, count > 0 ? text : "");
}

static void paths(void) {
  check(mkdir("dir", 0755) == 0, "mkdir dir");
  int fd = open("dir/file", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  check(fd >= 0, "create dir/file");
  check(write(fd, "nested", 6) == 6, "write dir/file");
  check(close(fd) == 0, "close dir/file");
  int dir = open("dir", O_RDONLY | O_DIRECTORY);
  check(dir >= 0, "open dir");
  int child = openat(dir, "file", O_RDONLY);
  check(child >= 0, "openat dir/file");
  read_back("openat reads", child);
  close(child);
  close(dir);
  failed_open("exclusive create of an existing file", "dir/file", O_WRONLY | O_CREAT | O_EXCL);
  failed_open("directory open of a file", "dir/file", O_RDONLY | O_DIRECTORY);
  failed_open("open of a missing file", "dir/missing", O_RDONLY);
  failed_open("open below a file", "dir/file/below", O_RDONLY);
}

static int file_flags(void) {
  int fd = open("data", O_RDWR | O_CREAT | O_TRUNC, 0644);
  check(fd >= 0, "create data");
  check(write(fd, "hello", 5) == 5, "write data");
  read_back("file reads", fd);
  say("append before F_SETFL: %d\n", (fcntl(fd, F_GETFL) & O_APPEND) != 0);
  check(fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_APPEND | O_NONBLOCK) == 0, "F_SETFL");
  int flags = fcntl(fd, F_GETFL);
  say("append after F_SETFL: %d\n", (flags & O_APPEND) != 0);
  say("nonblock after F_SETFL: %d\n", (flags & O_NONBLOCK) != 0);
  say("access mode kept: %d\n", (flags & O_ACCMODE) == O_RDWR);
  check(lseek(fd, 0, SEEK_SET) == 0, "seek before the append");
  check(write(fd, "!", 1) == 1, "append write");
  struct stat info;
  check(fstat(fd, &info) == 0, "fstat data");
  say("append write lands at the end: size %lld\n", (long long)info.st_size);
  read_back("file after append", fd);
  return fd;
}

static void show_poll(const char *what, struct pollfd *entries, nfds_t count, int timeout) {
  int ready = poll(entries, count, timeout);
  say("%s: %d", what, ready);
  for (nfds_t i = 0; i < count; i++) {
    short events = entries[i].revents;
    say(" [in %d out %d hup %d]", (events & POLLIN) != 0, (events & POLLOUT) != 0,
        (events & POLLHUP) != 0);
  }
  say("\n");
}

static void mixed_poll(int file) {
  int ends[2];
  check(pipe(ends) == 0, "pipe");
  struct pollfd entries[] = {
      {.fd = file, .events = POLLIN | POLLOUT},
      {.fd = ends[0], .events = POLLIN},
      {.fd = ends[1], .events = POLLOUT},
  };
  show_poll("file, empty pipe, pipe writer", entries, 3, NO_WAIT);
  show_poll("empty pipe alone times out", &entries[1], 1, SHORT_WAIT_MS);
  check(write(ends[1], "ping", 4) == 4, "write pipe");
  show_poll("file and filled pipe", entries, 2, NO_WAIT);
  char text[8] = {0};
  ssize_t count = read(ends[0], text, sizeof text - 1);
  say("pipe reads: %zd \"%s\"\n", count, text);
  check(close(ends[1]) == 0, "close pipe writer");
  show_poll("pipe after its writer closed", &entries[1], 1, NO_WAIT);
  count = read(ends[0], text, sizeof text);
  say("pipe read at end: %zd\n", count);
  close(ends[0]);
}

// Moves `from` onto `to`, closing whatever `to` held: preview1 fd_renumber
// under WASI, dup2 and close natively.
static int renumber(int from, int to) {
#ifdef __wasi__
  return __wasi_fd_renumber(from, to) == 0 ? 0 : -1;
#else
  if (dup2(from, to) != to)
    return -1;
  return close(from);
#endif
}

static void renumber_and_close(int file) {
  int other = open("other", O_RDWR | O_CREAT | O_TRUNC, 0644);
  check(other >= 0, "create other");
  check(dup2(other, RENUMBER_TARGET) == RENUMBER_TARGET, "occupy the target");
  close(other);
  check(renumber(file, RENUMBER_TARGET) == 0, "renumber onto an open descriptor");
  read_back("renumbered descriptor reads the moved file", RENUMBER_TARGET);
  int status = fcntl(file, F_GETFD);
  say("old number after renumber: %d %s\n", status, error_name(errno));
  say("close: %d\n", close(RENUMBER_TARGET));
  status = close(RENUMBER_TARGET);
  say("close again: %d %s\n", status, error_name(errno));
  char byte;
  ssize_t count = read(RENUMBER_TARGET, &byte, 1);
  say("read after close: %zd %s\n", count, error_name(errno));
}

// A generated file can report size zero without being empty.
static void positioned_reads(void) {
  int fd = open("/proc/self/status", O_RDONLY);
  check(fd >= 0, "open status");
  struct stat st;
  check(fstat(fd, &st) == 0 && st.st_size == 0, "status has no stored size");
  char text[5];
  check(pread(fd, text, 5, 0) == 5 && !memcmp(text, "Name:", 5), "pread status start");
  check(pread(fd, text, 3, 2) == 3 && !memcmp(text, "me:", 3), "pread status range");
  check(pread(fd, text, 1, 1 << 20) == 0, "pread past status");
  check(close(fd) == 0, "close status");
  fd = open("empty", O_CREAT | O_RDWR | O_TRUNC, 0600);
  check(fd >= 0, "create empty file");
  check(pread(fd, text, 1, 0) == 0 && pread(fd, text, 1, 1) == 0, "pread empty file");
  check(write(fd, "abc", 3) == 3, "fill file");
  check(pread(fd, text, 5, 0) == 3 && !memcmp(text, "abc", 3), "whole file");
  check(pread(fd, text, 3, 1) == 2 && !memcmp(text, "bc", 2), "cached range");
  check(pread(fd, text, 1, 3) == 0, "ordinary EOF");
  check(close(fd) == 0, "close file");
  say("pread: generated, empty and regular files match\n");
}

int main(void) {
  positioned_reads();
  paths();
  int file = file_flags();
  mixed_poll(file);
  renumber_and_close(file);
  return 0;
}
