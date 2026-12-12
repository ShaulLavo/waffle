// POSIX descriptor, wait and advisory lock checks for the shared libc's
// process surface. Built natively and against the patched wasi-libc sysroot
// with the command profile, process and lock objects. Both builds print the same lines
// (libc-process.expected).
// Only spawning and exec differ between the two.
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int take_signal(void);
#define WAFFLE_LIBC_FIXTURE_ON_EINTR() ((void)take_signal())
#include "libc-fixture.h"

#ifdef __wasi__
#include <wasi/api.h>

#define RUNTIME_PROC(name)                                                     \
  __attribute__((import_module("runtime_proc"), import_name(name)))
RUNTIME_PROC("spawn") extern int __waffle_spawn(const char *json, int length);
RUNTIME_PROC("exec") extern int __waffle_exec(const char *json, int length);
#endif

static const char *self_path;

static void sleep_ms(long ms) {
  struct timespec delay = {ms / 1000, (ms % 1000) * 1000000L};
  nanosleep(&delay, NULL);
}

static int is_open(int fd) {
  if (fcntl(fd, F_GETFD) < 0)
    return 0;
  // A Waffle child's preopened directories take the lowest free numbers.
  struct stat info;
  return fstat(fd, &info) == 0 && !S_ISDIR(info.st_mode);
}

#ifdef __wasi__
// Waffle bindings are explicit: pass every open non-preopen descriptor under
// its own number, as fork would, and let the kernel drop close-on-exec ones.
static int append(char *out, int at, int size, const char *format, ...) {
  va_list args;
  va_start(args, format);
  int length = vsnprintf(out + at, (size_t)(size - at), format, args);
  va_end(args);
  check(length >= 0 && length < size - at, "request fits");
  return at + length;
}

static int request(char *out, int size, char *const argv[], int with_job) {
  int at = append(out, 0, size, "{\"executable\":\"%s\",\"argv\":[", self_path);
  for (int i = 0; argv[i]; i++)
    at = append(out, at, size, "%s\"%s\"", i ? "," : "", argv[i]);
  at = append(out, at, size, "],\"env\":{},\"cwd\":\"/\",%s\"fds\":[",
              with_job ? "\"job\":0," : "");
  int first = 1;
  for (int fd = 0; fd < 64; fd++) {
    __wasi_prestat_t prestat;
    if (fcntl(fd, F_GETFD) < 0 || __wasi_fd_prestat_get(fd, &prestat) == 0)
      continue;
    at = append(out, at, size, "%s{\"child\":%d,\"parent\":%d}",
                first ? "" : ",", fd, fd);
    first = 0;
  }
  return append(out, at, size, "]}");
}

static pid_t spawn_child(char *const argv[]) {
  char json[2048];
  int length = request(json, sizeof json, argv, 1);
  int pid = __waffle_spawn(json, length);
  check(pid > 0, "spawn");
  return pid;
}

static void exec_self(char *const argv[]) {
  char json[2048];
  int length = request(json, sizeof json, argv, 0);
  errno = -__waffle_exec(json, length);
  check(0, "exec");
}
#else
static pid_t spawn_child(char *const argv[]) {
  pid_t pid = fork();
  check(pid >= 0, "fork");
  if (pid > 0)
    return pid;
  execv(self_path, argv);
  _exit(errno == ENOENT ? 127 : 126);
}

static void exec_self(char *const argv[]) {
  execv(self_path, argv);
  check(0, "exec");
}
#endif

static volatile sig_atomic_t delivered;

static void on_signal(int signal) { delivered = signal; }

static void watch_usr1(void) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_signal;
  check(sigaction(SIGUSR1, &action, NULL) == 0, "handler");
}

static void ignore_usr1(void) { check(signal(SIGUSR1, SIG_IGN) != SIG_ERR, "ignore"); }

static int take_signal(void) {
  int signal = delivered;
  delivered = 0;
  return signal;
}

static pid_t spawn_path(const char *path, char *const argv[]) {
  const char *saved = self_path;
  self_path = path;
  pid_t pid = spawn_child(argv);
  self_path = saved;
  return pid;
}

static void describe(const char *label, int status) {
  if (WIFEXITED(status)) {
    say("%s: exited %d\n", label, WEXITSTATUS(status));
    return;
  }
  if (WIFSIGNALED(status)) {
    say("%s: signaled %d\n", label, WTERMSIG(status));
    return;
  }
  say("%s: status %#x\n", label, status);
}

static void wait_for(const char *label, pid_t pid) {
  int status = 0;
  check(waitpid(pid, &status, 0) == pid, label);
  describe(label, status);
}

// A path under TMPDIR, or under / where Waffle runs the fixture without one.
static void scratch_path(char *path, size_t size, const char *name) {
  const char *directory = getenv("TMPDIR");
  snprintf(path, size, "%s/%s", directory && *directory ? directory : "", name);
}

// An existing regular file that is not a program: the start failure reads as 126.
static void wait_not_executable(void) {
  char path[256];
  scratch_path(path, sizeof path, "libc-process-not-executable");
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  check(fd >= 0, "create non-executable file");
  check(write(fd, "data\n", 5) == 5, "write non-executable file");
  close(fd);
  char *argv[] = {"not-executable", NULL};
  wait_for("  non-executable file", spawn_path(path, argv));
  check(unlink(path) == 0, "unlink non-executable file");
}

static const char *outcome(int result) {
  if (result == 0)
    return "ok";
  if (errno == EAGAIN)
    return "EAGAIN";
  // glibc and musl word EOVERFLOW's message differently.
  if (errno == EOVERFLOW)
    return "EOVERFLOW";
  return strerror(errno);
}

static struct flock range(short type, off_t start, off_t len) {
  struct flock lock;
  memset(&lock, 0, sizeof lock);
  lock.l_type = type;
  lock.l_whence = SEEK_SET;
  lock.l_start = start;
  lock.l_len = len;
  return lock;
}

// Prints what F_GETLK reported: the conflicting lock, or a free range with
// its fields left as they were.
static void say_lock(const char *label, const struct flock *lock) {
  if (lock->l_type == F_UNLCK) {
    say("  %s: unlocked, start %lld len %lld\n", label, (long long)lock->l_start,
        (long long)lock->l_len);
    return;
  }
  say("  %s: %s lock, start %lld len %lld\n", label,
      lock->l_type == F_WRLCK ? "write" : "read", (long long)lock->l_start,
      (long long)lock->l_len);
}

static char *number(int value) {
  static char buffers[8][16];
  static int next;
  char *text = buffers[next++ % 8];
  snprintf(text, sizeof buffers[0], "%d", value);
  return text;
}

// ---- Child roles ----------------------------------------------------------

// Arguments are name=fd pairs; numbers differ between hosts, names do not.
static int role_fds(int count, char **fds) {
  for (int i = 0; i < count; i++) {
    char *separator = strchr(fds[i], '=');
    check(separator != NULL, "name=fd");
    *separator = 0;
    say("  %s: %s\n", fds[i], is_open(atoi(separator + 1)) ? "open" : "closed");
  }
  return 0;
}

static char *named(const char *name, int fd) {
  static char buffers[8][32];
  static int next;
  char *text = buffers[next++ % 8];
  snprintf(text, sizeof buffers[0], "%s=%d", name, fd);
  return text;
}

static int role_write(int fd, const char *text) {
  check(write(fd, text, strlen(text)) == (ssize_t)strlen(text), "child write");
  return 0;
}

// Reads until EOF, then exits with the given code.
static int role_drain(int fd, int code) {
  char buffer[16];
  while (read(fd, buffer, sizeof buffer) > 0)
    continue;
  return code;
}

static int role_exec_fds(void) {
  int high = fcntl(1, F_DUPFD_CLOEXEC, 20);
  int pipe_fds[2];
  check(high >= 20, "F_DUPFD_CLOEXEC");
  check(pipe2(pipe_fds, O_CLOEXEC) == 0, "pipe2");
  int plain = dup(1);
  check(plain >= 0, "dup");
  int opened = open(self_path, O_RDONLY | O_CLOEXEC);
  check(opened >= 0, "open O_CLOEXEC");
  int cleared = fcntl(1, F_DUPFD_CLOEXEC, 50);
  check(cleared >= 50 && fcntl(cleared, F_SETFD, 0) == 0, "F_SETFD clear");
  char *argv[] = {(char *)self_path, "fds", named("F_DUPFD_CLOEXEC", high),
                  named("pipe2 read", pipe_fds[0]), named("pipe2 write", pipe_fds[1]),
                  named("open O_CLOEXEC", opened), named("dup", plain),
                  named("F_SETFD cleared", cleared), NULL};
  say("  before exec: close-on-exec %d %d %d %d %d\n",
      fcntl(high, F_GETFD) & FD_CLOEXEC, fcntl(pipe_fds[0], F_GETFD) & FD_CLOEXEC,
      fcntl(pipe_fds[1], F_GETFD) & FD_CLOEXEC, fcntl(opened, F_GETFD) & FD_CLOEXEC,
      fcntl(plain, F_GETFD) & FD_CLOEXEC);
  exec_self(argv);
  return 1;
}

// Waits for a blocked grandchild while the test sends it SIGUSR1.
static int role_interrupted(int ready) {
  watch_usr1();
  int pipe_fds[2];
  check(pipe2(pipe_fds, O_CLOEXEC) == 0, "pipe2");
  int reader = dup(pipe_fds[0]);
  char *argv[] = {(char *)self_path, "drain", number(reader), "0", NULL};
  pid_t child = spawn_child(argv);
  close(reader);
  check(write(ready, "r", 1) == 1, "ready");
  int status;
  pid_t result = waitpid(child, &status, 0);
  int error = errno;
  int sig = take_signal();
  ignore_usr1();
  say("  waitpid: %d, %s, signal %d\n", (int)result,
      error == EINTR ? "EINTR" : strerror(error), sig);
  close(pipe_fds[1]);
  while ((result = waitpid(child, &status, 0)) < 0 && errno == EINTR)
    take_signal();
  check(result == child, "waitpid after EINTR");
  describe("  grandchild", status);
  return 0;
}

// Probes the parent's write lock on [0, 10) from a second process.
static int role_record_locks(const char *path) {
  int fd = open(path, O_RDWR | O_CLOEXEC);
  check(fd >= 0, "child open");
  struct flock probe = range(F_WRLCK, 2, 4);
  check(fcntl(fd, F_GETLK, &probe) == 0, "F_GETLK");
  say_lock("F_GETLK over the parent's lock", &probe);
  say("  F_GETLK names the parent: %d\n", probe.l_pid == getppid());
  probe = range(F_RDLCK, 20, 10);
  check(fcntl(fd, F_GETLK, &probe) == 0, "F_GETLK free");
  say_lock("F_GETLK over a free range", &probe);
  // A range relative to the file offset finds the parent's lock taken
  // relative to the end of the file.
  check(lseek(fd, 28, SEEK_SET) == 28, "lseek");
  probe = range(F_RDLCK, 2, 1);
  probe.l_whence = SEEK_CUR;
  check(fcntl(fd, F_GETLK, &probe) == 0, "F_GETLK SEEK_CUR");
  say_lock("F_GETLK at SEEK_CUR + 2", &probe);
  struct flock want = range(F_RDLCK, 5, 10);
  say("  F_SETLK overlapping: %s\n", outcome(fcntl(fd, F_SETLK, &want)));
  want = range(F_WRLCK, 20, 10);
  say("  F_SETLK disjoint: %s\n", outcome(fcntl(fd, F_SETLK, &want)));
  // The same process after exec still sees the parent as the lock's owner. The
  // successor probes through a descriptor kept across exec: an explicit exec
  // request carries no root preopen, so it cannot open paths.
  int kept = open(path, O_RDWR);
  check(kept >= 0, "open kept descriptor");
  char *argv[] = {(char *)self_path, "record-locks-exec", number(kept), NULL};
  exec_self(argv);
  return 1;
}

// Runs in the prober after exec: the lock owner and the parent are unchanged.
static int role_record_locks_exec(int fd) {
  struct flock probe = range(F_WRLCK, 2, 4);
  check(fcntl(fd, F_GETLK, &probe) == 0, "F_GETLK after exec");
  say_lock("F_GETLK after exec", &probe);
  say("  F_GETLK after exec names the parent: %d\n", probe.l_pid == getppid());
  return 0;
}

// Blocks in F_SETLKW on a range the parent keeps, until a handled signal
// interrupts the wait.
static int role_lock_interrupt(const char *path, int ready) {
  watch_usr1();
  int fd = open(path, O_RDWR | O_CLOEXEC);
  check(fd >= 0, "child open");
  check(write(ready, "r", 1) == 1, "ready");
  struct flock want = range(F_WRLCK, 0, 10);
  int result = fcntl(fd, F_SETLKW, &want);
  int error = errno;
  int sig = take_signal();
  ignore_usr1();
  say("  F_SETLKW while the parent holds the range: %d, %s, signal %d\n", result,
      error == EINTR ? "EINTR" : strerror(error), sig);
  return 0;
}

// Signals readiness, then blocks in F_SETLKW until the parent unlocks.
static int role_lock_wait(const char *path, int ready) {
  int fd = open(path, O_RDWR | O_CLOEXEC);
  check(fd >= 0, "child open");
  check(write(ready, "r", 1) == 1, "ready");
  struct flock want = range(F_WRLCK, 0, 10);
  say("  F_SETLKW once the parent unlocks: %s\n", outcome(fcntl(fd, F_SETLKW, &want)));
  return 0;
}

static int role_flock(const char *path) {
  int fd = open(path, O_RDWR | O_CLOEXEC);
  check(fd >= 0, "child open");
  int exclusive = flock(fd, LOCK_EX | LOCK_NB);
  say("  child LOCK_EX|LOCK_NB: %s\n", outcome(exclusive));
  if (exclusive == 0)
    check(flock(fd, LOCK_UN) == 0, "LOCK_UN");
  say("  child LOCK_SH|LOCK_NB: %s\n", outcome(flock(fd, LOCK_SH | LOCK_NB)));
  // flock and fcntl locks are independent: the parent's flock does not
  // conflict with a record lock.
  struct flock want = range(F_WRLCK, 0, 10);
  say("  child F_SETLK: %s\n", outcome(fcntl(fd, F_SETLK, &want)));
  return 0;
}

static int role_main(int argc, char **argv) {
  const char *role = argv[1];
  if (!strcmp(role, "fds"))
    return role_fds(argc - 2, argv + 2);
  if (!strcmp(role, "write") && argc == 4)
    return role_write(atoi(argv[2]), argv[3]);
  if (!strcmp(role, "drain") && argc == 4)
    return role_drain(atoi(argv[2]), atoi(argv[3]));
  if (!strcmp(role, "exit") && argc == 3)
    return atoi(argv[2]);
  if (!strcmp(role, "kill-self") && argc == 3) {
    kill(getpid(), atoi(argv[2]));
    return 99;
  }
  if (!strcmp(role, "exec-fds"))
    return role_exec_fds();
  if (!strcmp(role, "interrupted") && argc == 3)
    return role_interrupted(atoi(argv[2]));
  if (!strcmp(role, "record-locks") && argc == 3)
    return role_record_locks(argv[2]);
  if (!strcmp(role, "record-locks-exec") && argc == 3)
    return role_record_locks_exec(atoi(argv[2]));
  if (!strcmp(role, "lock-wait") && argc == 4)
    return role_lock_wait(argv[2], atoi(argv[3]));
  if (!strcmp(role, "lock-interrupt") && argc == 4)
    return role_lock_interrupt(argv[2], atoi(argv[3]));
  if (!strcmp(role, "flock") && argc == 3)
    return role_flock(argv[2]);
  if (!strcmp(role, "identity") && argc == 3) {
    say("  child: getppid matches %d\n", getppid() == atoi(argv[2]));
    return 0;
  }
  say("unknown role %s\n", role);
  return 2;
}

// ---- Cases ----------------------------------------------------------------

static void case_pipe_eof(void) {
  say("pipe EOF after the last writer\n");
  int pipe_fds[2];
  check(pipe(pipe_fds) == 0, "pipe");
  check(fcntl(pipe_fds[0], F_SETFD, FD_CLOEXEC) == 0, "F_SETFD");
  check(fcntl(pipe_fds[0], F_GETFD) == FD_CLOEXEC, "F_GETFD set");
  char *argv[] = {(char *)self_path, "write", number(pipe_fds[1]), "peer", NULL};
  pid_t child = spawn_child(argv);
  close(pipe_fds[1]);
  char text[32];
  size_t length = 0;
  for (;;) {
    ssize_t count = read(pipe_fds[0], text + length, sizeof text - 1 - length);
    check(count >= 0, "read");
    if (count == 0)
      break;
    length += (size_t)count;
  }
  text[length] = 0;
  say("  read \"%s\" then EOF\n", text);
  wait_for("  writer", child);
  close(pipe_fds[0]);
}

// One poll of a pipe end for `events`, without waiting, printing each bit it reports: Linux's
// pipe_poll sets POLLIN only while bytes are queued, POLLHUP once no writer is left, and
// POLLERR on a write end once no reader is left.
static void poll_line(const char *label, int fd, short events) {
  struct pollfd entry = {.fd = fd, .events = events};
  int ready = poll(&entry, 1, 0);
  say("  %s: %d%s%s%s%s%s\n", label, ready, entry.revents & POLLIN ? " POLLIN" : "",
      entry.revents & POLLOUT ? " POLLOUT" : "", entry.revents & POLLERR ? " POLLERR" : "",
      entry.revents & POLLHUP ? " POLLHUP" : "", entry.revents & POLLNVAL ? " POLLNVAL" : "");
}

static void case_pipe_poll(void) {
  say("poll of a pipe's ends\n");
  int pipe_fds[2];
  check(pipe(pipe_fds) == 0, "pipe");
  poll_line("empty, writer open", pipe_fds[0], POLLIN);
  check(write(pipe_fds[1], "x", 1) == 1, "write");
  poll_line("one byte, writer open", pipe_fds[0], POLLIN);
  close(pipe_fds[1]);
  poll_line("one byte, no writer", pipe_fds[0], POLLIN);
  char byte;
  check(read(pipe_fds[0], &byte, 1) == 1, "read");
  poll_line("drained, no writer", pipe_fds[0], POLLIN);
  close(pipe_fds[0]);
  check(pipe(pipe_fds) == 0, "pipe");
  poll_line("write end, reader open", pipe_fds[1], POLLOUT);
  close(pipe_fds[0]);
  poll_line("write end, no reader", pipe_fds[1], POLLOUT);
  close(pipe_fds[1]);
}

static void case_epipe(void) {
  say("EPIPE once the only reader exits\n");
  int pipe_fds[2];
  check(pipe2(pipe_fds, O_CLOEXEC) == 0, "pipe2");
  int reader = dup(pipe_fds[0]);
  close(pipe_fds[0]);
  char *argv[] = {(char *)self_path, "exit", "0", NULL};
  pid_t child = spawn_child(argv);
  close(reader);
  wait_for("  reader", child);
  ssize_t written = write(pipe_fds[1], "x", 1);
  say("  write: %d, %s\n", (int)written, errno == EPIPE ? "EPIPE" : strerror(errno));
  close(pipe_fds[1]);
}

static void case_dup2(void) {
  say("dup2 onto an open descriptor\n");
  int first[2], second[2];
  check(pipe(first) == 0 && pipe(second) == 0, "pipes");
  check(fcntl(first[1], F_SETFD, FD_CLOEXEC) == 0, "F_SETFD");
  check(dup2(second[1], first[1]) == first[1], "dup2");
  say("  replaced close-on-exec: %d\n", fcntl(first[1], F_GETFD) & FD_CLOEXEC);
  check(write(first[1], "y", 1) == 1, "write through dup2");
  char byte = 0;
  check(read(second[0], &byte, 1) == 1, "read second");
  say("  second pipe read '%c'\n", byte);
  ssize_t eof = read(first[0], &byte, 1);
  say("  first pipe read after its writer was replaced: %d\n", (int)eof);
  close(first[0]);
  close(first[1]);
  close(second[0]);
  close(second[1]);

  say("dup2 onto itself\n");
  int same[2];
  check(pipe2(same, O_CLOEXEC) == 0, "pipe2");
  say("  dup2(fd, fd) = fd: %d\n", dup2(same[0], same[0]) == same[0]);
  say("  close-on-exec kept: %d\n", fcntl(same[0], F_GETFD) & FD_CLOEXEC);
  close(same[0]);
  close(same[1]);
  errno = 0;
  int closed = dup2(same[0], same[0]);
  say("  dup2 of a closed fd: %d, %s\n", closed, errno == EBADF ? "EBADF" : strerror(errno));
  errno = 0;
  closed = dup3(1, 1, O_CLOEXEC);
  say("  dup3(fd, fd): %d, %s\n", closed, errno == EINVAL ? "EINVAL" : strerror(errno));
  int target[2];
  check(pipe(target) == 0, "pipe");
  int dupped = dup3(target[0], target[1], O_CLOEXEC);
  say("  dup3 onto an open fd with O_CLOEXEC: %d, close-on-exec %d\n", dupped == target[1],
      fcntl(target[1], F_GETFD) & FD_CLOEXEC);
  close(target[0]);
  close(target[1]);
}

static void case_cloexec_spawn(void) {
  say("close-on-exec descriptors after spawn\n");
  int high = fcntl(1, F_DUPFD_CLOEXEC, 20);
  int pipe_fds[2];
  check(high >= 20, "F_DUPFD_CLOEXEC");
  check(pipe2(pipe_fds, O_CLOEXEC) == 0, "pipe2");
  int plain = fcntl(1, F_DUPFD, 30);
  check(plain >= 30, "F_DUPFD");
  int opened = open(self_path, O_RDONLY | O_CLOEXEC);
  check(opened >= 0, "open O_CLOEXEC");
  say("  open O_CLOEXEC sets FD_CLOEXEC: %d\n", fcntl(opened, F_GETFD) == FD_CLOEXEC);
  // A flagged source duplicated with dup2: only the new, unflagged binding reaches the child.
  int copy = dup2(high, 40);
  check(copy == 40, "dup2 flagged source");
  say("  dup2 of a flagged source: source %d, copy %d\n", fcntl(high, F_GETFD) & FD_CLOEXEC,
      fcntl(copy, F_GETFD) & FD_CLOEXEC);
  int cleared = fcntl(1, F_DUPFD_CLOEXEC, 50);
  check(cleared >= 50 && fcntl(cleared, F_SETFD, 0) == 0, "F_SETFD clear");
  say("  F_SETFD 0 clears the flag: %d\n", fcntl(cleared, F_GETFD) == 0);
  char *argv[] = {(char *)self_path, "fds", named("F_DUPFD_CLOEXEC", high),
                  named("pipe2 read", pipe_fds[0]), named("pipe2 write", pipe_fds[1]),
                  named("open O_CLOEXEC", opened), named("F_DUPFD", plain),
                  named("dup2 copy", copy), named("F_SETFD cleared", cleared), NULL};
  wait_for("  child", spawn_child(argv));
  close(cleared);
  close(high);
  close(pipe_fds[0]);
  close(pipe_fds[1]);
  close(plain);
  close(opened);
  close(copy);
}

static void case_cloexec_exec(void) {
  say("close-on-exec descriptors after exec\n");
  char *argv[] = {(char *)self_path, "exec-fds", NULL};
  wait_for("  successor", spawn_child(argv));
}

static void case_statuses(void) {
  say("wait statuses\n");
  char *exit_argv[] = {(char *)self_path, "exit", "7", NULL};
  wait_for("  exit 7", spawn_child(exit_argv));
  char *kill_argv[] = {(char *)self_path, "kill-self", number(SIGTERM), NULL};
  wait_for("  kill(getpid(), SIGTERM)", spawn_child(kill_argv));

  int pipe_fds[2];
  check(pipe2(pipe_fds, O_CLOEXEC) == 0, "pipe2");
  int reader = dup(pipe_fds[0]);
  char *drain_argv[] = {(char *)self_path, "drain", number(reader), "0", NULL};
  pid_t child = spawn_child(drain_argv);
  close(reader);
  check(kill(child, 0) == 0, "kill(child, 0)");
  check(kill(child, SIGINT) == 0, "kill(child, SIGINT)");
  wait_for("  kill(child, SIGINT)", child);
  close(pipe_fds[0]);
  close(pipe_fds[1]);

  char *missing_argv[] = {"missing", NULL};
  wait_for("  missing executable", spawn_path("/no/such/program", missing_argv));
  wait_not_executable();

  char *identity_argv[] = {(char *)self_path, "identity", number(getpid()), NULL};
  wait_for("  identity", spawn_child(identity_argv));
}

static void case_wnohang(void) {
  say("WNOHANG and a null status\n");
  int pipe_fds[2];
  check(pipe2(pipe_fds, O_CLOEXEC) == 0, "pipe2");
  int reader = dup(pipe_fds[0]);
  char *argv[] = {(char *)self_path, "drain", number(reader), "3", NULL};
  pid_t child = spawn_child(argv);
  close(reader);
  int status = -1;
  pid_t result = waitpid(child, &status, WNOHANG);
  say("  running child: %d, status untouched %d\n", (int)result, status == -1);
  close(pipe_fds[1]);
  result = waitpid(child, NULL, 0);
  say("  blocking null-status wait returns the pid: %d\n", result == child);
  errno = 0;
  result = waitpid(child, &status, WNOHANG);
  say("  second wait: %d, %s\n", (int)result, errno == ECHILD ? "ECHILD" : strerror(errno));
  close(pipe_fds[0]);
}

static void case_eintr(void) {
  say("EINTR from a handled signal\n");
  int ready[2];
  check(pipe2(ready, O_CLOEXEC) == 0, "pipe2");
  int writer = dup(ready[1]);
  char *argv[] = {(char *)self_path, "interrupted", number(writer), NULL};
  pid_t child = spawn_child(argv);
  close(writer);
  close(ready[1]);
  char byte;
  check(read(ready[0], &byte, 1) == 1, "ready");
  close(ready[0]);
  // Keep signalling until the waiter answers: it may take one before it waits.
  int status;
  pid_t result;
  while ((result = waitpid(child, &status, WNOHANG)) == 0) {
    kill(child, SIGUSR1);
    sleep_ms(10);
  }
  check(result == child, "waitpid interrupted child");
  describe("  waiter", status);
}

static int create_lock_file(char *path, size_t size) {
  scratch_path(path, size, "libc-process-locks");
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  check(fd >= 0, "create lock file");
  check(write(fd, "0123456789abcdefghijklmnopqrstuv", 32) == 32, "write lock file");
  return fd;
}

// Spawns `role path ready-fd` and returns once the child reports ready.
static pid_t spawn_when_ready(const char *role, const char *path) {
  int ready[2];
  check(pipe2(ready, O_CLOEXEC) == 0, "pipe2");
  int writer = dup(ready[1]);
  char *argv[] = {(char *)self_path, (char *)role, (char *)path, number(writer), NULL};
  pid_t child = spawn_child(argv);
  close(writer);
  close(ready[1]);
  char byte;
  check(read(ready[0], &byte, 1) == 1, "ready");
  close(ready[0]);
  return child;
}

static void case_record_locks(void) {
  say("fcntl record locks between two processes\n");
  char path[256];
  int fd = create_lock_file(path, sizeof path);
  struct flock held = range(F_WRLCK, 0, 10);
  check(fcntl(fd, F_SETLK, &held) == 0, "F_SETLK");
  // The last two bytes, [30, 32), relative to the end of the file.
  struct flock tail = range(F_WRLCK, -2, 2);
  tail.l_whence = SEEK_END;
  check(fcntl(fd, F_SETLK, &tail) == 0, "F_SETLK SEEK_END");
  char *argv[] = {(char *)self_path, "record-locks", path, NULL};
  wait_for("  prober", spawn_child(argv));
  // The prober's lock on [20, 30) went away when it exited.
  struct flock probe = range(F_WRLCK, 20, 10);
  check(fcntl(fd, F_GETLK, &probe) == 0, "F_GETLK");
  say_lock("F_GETLK after the prober exited", &probe);

  // The parent keeps [0, 10) until the interrupted child exits, so the child
  // can only finish with EINTR. Keep signalling until it answers: it may take
  // one before it waits.
  pid_t child = spawn_when_ready("lock-interrupt", path);
  int status;
  pid_t result;
  while ((result = waitpid(child, &status, WNOHANG)) == 0) {
    kill(child, SIGUSR1);
    sleep_ms(10);
  }
  check(result == child, "waitpid interrupted locker");
  describe("  interrupted locker", status);

  child = spawn_when_ready("lock-wait", path);
  // Give the waiter time to block; it takes the lock either way.
  sleep_ms(50);
  held.l_type = F_UNLCK;
  check(fcntl(fd, F_SETLK, &held) == 0, "F_SETLK unlock");
  wait_for("  waiter", child);
  close(fd);
  check(unlink(path) == 0, "unlink lock file");
}

static void case_flock(void) {
  say("flock between two processes\n");
  char path[256];
  int fd = create_lock_file(path, sizeof path);
  say("  LOCK_EX: %s\n", outcome(flock(fd, LOCK_EX)));
  char *argv[] = {(char *)self_path, "flock", path, NULL};
  wait_for("  contender", spawn_child(argv));
  say("  LOCK_UN: %s\n", outcome(flock(fd, LOCK_UN)));
  wait_for("  contender", spawn_child(argv));
  close(fd);
  check(unlink(path) == 0, "unlink lock file");
}

// One fcntl record-lock request over [0, 10) with the given type and whence.
static const char *lock_span(int fd, int cmd, short type, short whence, off_t start, off_t len) {
  struct flock lock = range(type, start, len);
  lock.l_whence = whence;
  return outcome(fcntl(fd, cmd, &lock));
}

static const char *lock_request(int fd, int cmd, short type, short whence) {
  return lock_span(fd, cmd, type, whence, 0, 10);
}

// Linux's fcntl reports a closed descriptor (EBADF) before it checks the request, and an invalid
// whence, range or type (EINVAL, or EOVERFLOW for a range past the largest offset) before the
// descriptor's access mode (EBADF). A range error comes before a bad F_SETLK type.
static void case_lock_errors(void) {
  say("fcntl record lock errors\n");
  char path[256];
  int fd = create_lock_file(path, sizeof path);
  int reader = open(path, O_RDONLY | O_CLOEXEC);
  check(reader >= 0, "open reader");
  int closed = dup(fd);
  check(closed >= 0 && close(closed) == 0, "close a descriptor");
  say("  closed F_SETLK bad type: %s\n", lock_request(closed, F_SETLK, 99, SEEK_SET));
  say("  closed F_GETLK bad type: %s\n", lock_request(closed, F_GETLK, 99, SEEK_SET));
  say("  closed F_SETLK bad whence: %s\n", lock_request(closed, F_SETLK, F_WRLCK, 99));
  say("  closed F_GETLK F_UNLCK: %s\n", lock_request(closed, F_GETLK, F_UNLCK, SEEK_SET));
  say("  closed F_SETLKW: %s\n", lock_request(closed, F_SETLKW, F_WRLCK, SEEK_SET));
  say("  read-only F_SETLK bad type: %s\n", lock_request(reader, F_SETLK, 99, SEEK_SET));
  say("  read-only F_SETLK bad whence: %s\n", lock_request(reader, F_SETLK, F_WRLCK, 99));
  say("  read-only F_GETLK F_UNLCK: %s\n", lock_request(reader, F_GETLK, F_UNLCK, SEEK_SET));
  say("  read-only F_SETLK F_WRLCK: %s\n", lock_request(reader, F_SETLK, F_WRLCK, SEEK_SET));
  say("  read-only F_GETLK F_WRLCK: %s\n", lock_request(reader, F_GETLK, F_WRLCK, SEEK_SET));
  say("  read-only F_SETLK F_UNLCK: %s\n", lock_request(reader, F_SETLK, F_UNLCK, SEEK_SET));
  say("  read-only F_SETLK F_WRLCK negative start: %s\n",
      lock_span(reader, F_SETLK, F_WRLCK, SEEK_SET, -1, 10));
  say("  read-only F_SETLK F_WRLCK before SEEK_END: %s\n",
      lock_span(reader, F_SETLK, F_WRLCK, SEEK_END, -100, 10));
  say("  read-only F_SETLK bad type past the largest offset: %s\n",
      lock_span(reader, F_SETLK, 99, SEEK_SET, LLONG_MAX, 2));
  say("  read-only F_GETLK negative start: %s\n",
      lock_span(reader, F_GETLK, F_WRLCK, SEEK_SET, -1, 10));
  close(reader);
  close(fd);
  check(unlink(path) == 0, "unlink lock file");
}

static volatile sig_atomic_t self_kill_count;

static void on_self_kill(int sig) {
  (void)sig;
  self_kill_count++;
}

static void case_self_kill(void) {
  say("self-kill signal delivery\n");
  self_kill_count = 0;
  struct sigaction action, old;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_self_kill;
  sigemptyset(&action.sa_mask);
  check(sigaction(SIGUSR1, &action, &old) == 0, "sigaction SIGUSR1");

  // Signal 0 probes without dispatching.
  check(kill(getpid(), 0) == 0, "kill(self, 0)");
  say("  probe count: %d\n", (int)self_kill_count);

  // Unblocked handled self-kill invokes the handler before kill returns.
  check(kill(getpid(), SIGUSR1) == 0, "kill(self, SIGUSR1)");
  say("  immediate handled count: %d\n", (int)self_kill_count);

  // Blocked self-kill stays pending until unblocked, then delivers before sigprocmask returns.
  sigset_t set, pend;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  check(sigprocmask(SIG_BLOCK, &set, NULL) == 0, "block SIGUSR1");
  check(kill(getpid(), SIGUSR1) == 0, "blocked kill(self, SIGUSR1)");
  check(sigpending(&pend) == 0, "sigpending");
  say("  blocked count: %d, pending: %d\n", (int)self_kill_count,
      sigismember(&pend, SIGUSR1));
  check(kill(getpid(), 0) == 0, "blocked kill(self, 0)");
  say("  blocked probe count: %d\n", (int)self_kill_count);
  check(sigprocmask(SIG_UNBLOCK, &set, NULL) == 0, "unblock SIGUSR1");
  check(sigpending(&pend) == 0, "sigpending after unblock");
  say("  unblocked count: %d, pending: %d\n", (int)self_kill_count,
      sigismember(&pend, SIGUSR1));

  check(sigaction(SIGUSR1, &old, NULL) == 0, "restore SIGUSR1");
}

/** Count Linux's processor records and per-CPU stat rows, including files larger than a page. */
static long cpu_rows(const char *path, const char *prefix) {
  FILE *file = fopen(path, "r");
  check(file != NULL, path);
  long count = 0;
  char *line = NULL;
  size_t capacity = 0;
  size_t length = strlen(prefix);
  while (getline(&line, &capacity, file) >= 0) {
    if (strncmp(line, prefix, length) != 0 || !isdigit((unsigned char)line[length]))
      continue;
    char *end;
    long cpu = strtol(line + length, &end, 10);
    check(cpu == count && (*end == ' ' || *end == '\n'), "numbered CPU row");
    count++;
  }
  free(line);
  check(feof(file) && !ferror(file), "CPU rows complete");
  fclose(file);
  return count;
}

static void case_system_info(void) {
  struct utsname name;
  check(uname(&name) == 0, "uname");
  FILE *file = fopen("/proc/sys/kernel/osrelease", "r");
  check(file != NULL, "open osrelease");
  char release[sizeof name.release + 1];
  check(fgets(release, sizeof release, file) != NULL, "read osrelease");
  check(fgetc(file) == EOF && !ferror(file), "one osrelease line");
  fclose(file);
  size_t length = strcspn(release, "\n");
  check(length > 0 && release[length] == '\n', "terminated release");
  release[length] = '\0';
  check(strcmp(name.release, release) == 0, "uname release");
  say("uname -r matches /proc/sys/kernel/osrelease\n");

  long online = sysconf(_SC_NPROCESSORS_ONLN);
  check(online > 0 && online == sysconf(_SC_NPROCESSORS_CONF), "sysconf CPU counts");
  check(cpu_rows("/proc/cpuinfo", "processor\t: ") == online, "cpuinfo processors");
  check(cpu_rows("/proc/stat", "cpu") == online, "stat CPUs");
#ifdef __wasi__
  const char *expected = getenv("WAFFLE_TEST_CPUS");
  check(expected && online == strtol(expected, NULL, 10), "host CPU count");
#endif
  say("sysconf online and configured CPUs match processor and cpuN rows\n");
}

#ifdef __wasi__
// Waffle's documented limits. Linux accepts these calls, so they print nothing and are not
// compared with native output; a mismatch fails the run through check().
static void check_waffle_limits(void) {
  int pipe_fds[2];
  errno = 0;
  check(pipe2(pipe_fds, O_NONBLOCK) == -1 && errno == EINVAL, "pipe2(O_NONBLOCK) is EINVAL");
  int status;
  errno = 0;
  check(waitpid(getpid(), &status, WUNTRACED) == -1 && errno == ECHILD,
        "waitpid(self, WUNTRACED) is ECHILD");
  errno = 0;
  check(waitpid(getpid(), &status, 0x100) == -1 && errno == EINVAL,
        "waitpid(invalid option) is EINVAL");
  errno = 0;
  check(waitpid(-1, &status, WNOHANG) == -1 && errno == ECHILD, "waitpid(-1) with no children is ECHILD");
  errno = 0;
  check(waitpid(0, &status, WNOHANG) == -1 && errno == ECHILD, "waitpid(0) with no children is ECHILD");
  errno = 0;
  check(kill(-1, 0) == -1 && errno == ENOSYS, "kill(-1, 0) is ENOSYS");
  errno = 0;
  check(kill(-1, SIGUSR1) == -1 && errno == ENOSYS, "kill(-1, SIGUSR1) is ENOSYS");
}
#endif

int main(int argc, char **argv) {
#ifdef __wasi__
  self_path = argv[0];
#else
  self_path = "/proc/self/exe";
#endif
  signal(SIGPIPE, SIG_IGN);
  if (argc > 1)
    return role_main(argc, argv);
  case_pipe_eof();
  case_pipe_poll();
  case_epipe();
  case_dup2();
  case_cloexec_spawn();
  case_cloexec_exec();
  case_statuses();
  case_wnohang();
  case_eintr();
  case_record_locks();
  case_flock();
  case_lock_errors();
  case_self_kill();
  case_system_info();
#ifdef __wasi__
  check_waffle_limits();
#endif
  say("done\n");
  return 0;
}
