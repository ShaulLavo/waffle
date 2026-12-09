// S2b SIGPIPE conformance fixture (Linux oracle parity + Phase 1 fork child landing).
// Covers pipe & AF_UNIX socket write, writev, send, stack/heap sendmsg under
// SIG_DFL (fork & posix_spawn), SIG_IGN, blocked+unblock, handled (exact single raise
// with errno preservation), MSG_NOSIGNAL, zero-length write, and partial write.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static volatile sig_atomic_t pipe_hits;
static volatile sig_atomic_t usr1_hits;

static void on_sigpipe(int sig) {
  if (sig == SIGPIPE) pipe_hits++;
  errno = ENOENT; // Verify libc preserves EPIPE across handler dispatch.
}

static void on_sigusr1(int sig) {
  if (sig == SIGUSR1) usr1_hits++;
}

static void fail(const char *msg, int line) {
  fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", line, msg, errno);
  fflush(stderr);
  _exit(2);
}

#define CHECK(cond) do { if (!(cond)) fail(#cond, __LINE__); } while (0)

static void open_broken_pipe(int *wr_out) {
  int p[2];
  CHECK(pipe(p) == 0);
  CHECK(close(p[0]) == 0);
  *wr_out = p[1];
}

static void open_broken_socket(int *s_out) {
  int sv[2];
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  CHECK(close(sv[1]) == 0);
  *s_out = sv[0];
}

static void run_fork_pipe_case(const char *label, int use_writev) {
  int wr = -1;
  open_broken_pipe(&wr);
  pid_t child = fork();
  if (child == 0) {
    ssize_t written;
    if (use_writev) {
      char a[] = "a";
      char b[] = "b";
      struct iovec iov[2] = {{a, 1}, {b, 1}};
      written = writev(wr, iov, 2);
    } else {
      written = write(wr, "x", 1);
    }
    _exit(written >= 0 ? 98 : 99);
  }
  CHECK(child > 0);
  int st = 0;
  CHECK(waitpid(child, &st, 0) == child);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGPIPE);
  CHECK(close(wr) == 0);
  printf("fork-%s: signaled=%d term=%d\n", label, WIFSIGNALED(st) ? 1 : 0, WTERMSIG(st));
}

static void run_fork_socket_case(const char *label, int kind) {
  int s = -1;
  open_broken_socket(&s);
  size_t chunk_len = (kind == 4) ? 4096 : 16;
  char *a = malloc(chunk_len);
  char *b = malloc(chunk_len);
  CHECK(a != NULL && b != NULL);
  memset(a, 'A', chunk_len);
  memset(b, 'B', chunk_len);
  pid_t child = fork();
  if (child == 0) {
    ssize_t written;
    if (kind == 0) {
      written = write(s, "x", 1);
    } else if (kind == 1) {
      struct iovec iov[2] = {{a, 4}, {b, 4}};
      written = writev(s, iov, 2);
    } else if (kind == 2) {
      written = send(s, "x", 1, 0);
    } else {
      struct iovec iov[2] = {{a, chunk_len}, {b, chunk_len}};
      struct msghdr msg;
      memset(&msg, 0, sizeof msg);
      msg.msg_iov = iov;
      msg.msg_iovlen = 2;
      written = sendmsg(s, &msg, 0);
    }
    _exit(written >= 0 ? 98 : 99);
  }
  CHECK(child > 0);
  int st = 0;
  CHECK(waitpid(child, &st, 0) == child);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGPIPE);
  free(a);
  free(b);
  CHECK(close(s) == 0);
  printf("fork-%s: signaled=%d term=%d\n", label, WIFSIGNALED(st) ? 1 : 0, WTERMSIG(st));
}

static void test_spawn_default_pipe(const char *self_path) {
  int wr = -1;
  open_broken_pipe(&wr);
  posix_spawn_file_actions_t fa;
  CHECK(posix_spawn_file_actions_init(&fa) == 0);
  CHECK(posix_spawn_file_actions_adddup2(&fa, wr, STDOUT_FILENO) == 0);
  char *argv[] = {(char *)self_path, (char *)"--write-stdout", NULL};
  pid_t child = -1;
  CHECK(posix_spawn(&child, self_path, &fa, NULL, argv, environ) == 0);
  CHECK(posix_spawn_file_actions_destroy(&fa) == 0);
  CHECK(close(wr) == 0);
  int st = 0;
  CHECK(waitpid(child, &st, 0) == child);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGPIPE);
  printf("spawn-pipe-write: signaled=%d term=%d\n", WIFSIGNALED(st) ? 1 : 0, WTERMSIG(st));
}

static void test_pipe_dispositions(void) {
  int wr = -1;
  open_broken_pipe(&wr);

  // 1. SIG_IGN -> EPIPE without termination.
  struct sigaction ign, old_sa;
  memset(&ign, 0, sizeof ign);
  ign.sa_handler = SIG_IGN;
  CHECK(sigaction(SIGPIPE, &ign, &old_sa) == 0);
  errno = 0;
  CHECK(write(wr, "x", 1) == -1 && errno == EPIPE);
  char a[] = "a", b[] = "b";
  struct iovec iov[2] = {{a, 1}, {b, 1}};
  errno = 0;
  CHECK(writev(wr, iov, 2) == -1 && errno == EPIPE);
  printf("pipe-ign: ok\n");

  // 2. Handled SIGPIPE -> exact single handler invocation + errno == EPIPE.
  struct sigaction hdl;
  memset(&hdl, 0, sizeof hdl);
  hdl.sa_handler = on_sigpipe;
  CHECK(sigaction(SIGPIPE, &hdl, NULL) == 0);

  // Zero-length write must NOT raise SIGPIPE.
  pipe_hits = 0;
  CHECK(write(wr, "", 0) == 0);
  CHECK(pipe_hits == 0);

  // Non-empty write and writev each fire handler exactly once.
  pipe_hits = 0;
  errno = 0;
  CHECK(write(wr, "x", 1) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 1);

  pipe_hits = 0;
  errno = 0;
  CHECK(writev(wr, iov, 2) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 1);
  printf("pipe-handled: ok\n");

  // 3. Blocked SIGPIPE -> returns EPIPE, stays pending, delivers on unblock.
  sigset_t mask, old_mask, pend;
  sigemptyset(&mask);
  sigaddset(&mask, SIGPIPE);
  CHECK(sigprocmask(SIG_BLOCK, &mask, &old_mask) == 0);
  pipe_hits = 0;
  errno = 0;
  CHECK(write(wr, "x", 1) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 0);
  CHECK(sigpending(&pend) == 0);
  CHECK(sigismember(&pend, SIGPIPE) == 1);
  CHECK(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0);
  CHECK(pipe_hits == 1);
  printf("pipe-blocked: ok\n");

  // 4. Partial nonblocking write on open pipe -> returns strictly short count, never raises SIGPIPE.
  int open_p[2];
  CHECK(pipe(open_p) == 0);
  int fl = fcntl(open_p[1], F_GETFL, 0);
  CHECK(fl >= 0 && fcntl(open_p[1], F_SETFL, fl | O_NONBLOCK) == 0);
  static char fill[4096];
  static char drain[4096];
  static char big[8192];
  memset(fill, 'z', sizeof fill);
  memset(big, 'q', sizeof big);
  int hit_eagain = 0;
  pipe_hits = 0;
  for (int i = 0; i < 256; i++) {
    ssize_t n = write(open_p[1], fill, sizeof fill);
    if (n > 0) continue;
    CHECK(errno == EAGAIN || errno == EWOULDBLOCK);
    hit_eagain = 1;
    break;
  }
  CHECK(hit_eagain == 1);
  // Drain one 4 KiB page so > PIPE_BUF write fits only partially on both Linux and Waffle.
  size_t drained = 0;
  while (drained < sizeof drain) {
    ssize_t r = read(open_p[0], drain + drained, sizeof drain - drained);
    CHECK(r > 0);
    drained += (size_t)r;
  }
  ssize_t short_n = write(open_p[1], big, sizeof big);
  CHECK(short_n > 0 && short_n < (ssize_t)sizeof big);
  CHECK(pipe_hits == 0);
  CHECK(close(open_p[0]) == 0);
  CHECK(close(open_p[1]) == 0);
  printf("pipe-partial: ok\n");

  CHECK(sigaction(SIGPIPE, &old_sa, NULL) == 0);
  CHECK(close(wr) == 0);
}

static void test_socket_dispositions(void) {
  int s = -1;
  open_broken_socket(&s);

  // 1. MSG_NOSIGNAL under default SIGPIPE returns EPIPE without terminating.
  errno = 0;
  CHECK(send(s, "x", 1, MSG_NOSIGNAL) == -1 && errno == EPIPE);
  printf("sock-nosignal-dfl: ok\n");

  // 2. SIG_IGN -> EPIPE without termination across write/send.
  struct sigaction ign, old_sa;
  memset(&ign, 0, sizeof ign);
  ign.sa_handler = SIG_IGN;
  CHECK(sigaction(SIGPIPE, &ign, &old_sa) == 0);
  errno = 0;
  CHECK(write(s, "x", 1) == -1 && errno == EPIPE);
  errno = 0;
  CHECK(send(s, "x", 1, 0) == -1 && errno == EPIPE);
  printf("sock-ign: ok\n");

  // 3. Handled SIGPIPE -> exact single invocation across write, writev, send, stack/heap sendmsg.
  struct sigaction hdl;
  memset(&hdl, 0, sizeof hdl);
  hdl.sa_handler = on_sigpipe;
  CHECK(sigaction(SIGPIPE, &hdl, NULL) == 0);

  pipe_hits = 0;
  errno = 0;
  CHECK(write(s, "w", 1) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 1);

  char a[] = "a", b[] = "b";
  struct iovec wiov[2] = {{a, 1}, {b, 1}};
  pipe_hits = 0;
  errno = 0;
  CHECK(writev(s, wiov, 2) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 1);

  pipe_hits = 0;
  errno = 0;
  CHECK(send(s, "s", 1, 0) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 1);

  struct msghdr smsg;
  memset(&smsg, 0, sizeof smsg);
  smsg.msg_iov = wiov;
  smsg.msg_iovlen = 2;
  pipe_hits = 0;
  errno = 0;
  CHECK(sendmsg(s, &smsg, 0) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 1);

  static char big_a[3000];
  static char big_b[3000];
  struct iovec big_iov[2] = {{big_a, sizeof big_a}, {big_b, sizeof big_b}};
  struct msghdr big_msg;
  memset(&big_msg, 0, sizeof big_msg);
  big_msg.msg_iov = big_iov;
  big_msg.msg_iovlen = 2;
  pipe_hits = 0;
  errno = 0;
  CHECK(sendmsg(s, &big_msg, 0) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 1);

  // MSG_NOSIGNAL suppresses handled SIGPIPE too.
  pipe_hits = 0;
  errno = 0;
  CHECK(send(s, "x", 1, MSG_NOSIGNAL) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 0);
  printf("sock-handled: ok\n");

  // 4. Blocked SIGPIPE on socket write -> stays pending, delivers on unblock.
  sigset_t mask, old_mask, pend;
  sigemptyset(&mask);
  sigaddset(&mask, SIGPIPE);
  CHECK(sigprocmask(SIG_BLOCK, &mask, &old_mask) == 0);
  pipe_hits = 0;
  errno = 0;
  CHECK(write(s, "b", 1) == -1 && errno == EPIPE);
  CHECK(pipe_hits == 0);
  CHECK(sigpending(&pend) == 0);
  CHECK(sigismember(&pend, SIGPIPE) == 1);
  CHECK(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0);
  CHECK(pipe_hits == 1);
  printf("sock-blocked: ok\n");

  CHECK(sigaction(SIGPIPE, &old_sa, NULL) == 0);
  CHECK(close(s) == 0);
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--write-stdout") == 0) {
    ssize_t written = write(STDOUT_FILENO, "hello\n", 6);
    return written >= 0 ? 98 : 99;
  }

  // Install a SIGUSR1 handler so __waffle_signal_dispatch is linked and exported.
  struct sigaction usr1;
  memset(&usr1, 0, sizeof usr1);
  usr1.sa_handler = on_sigusr1;
  sigemptyset(&usr1.sa_mask);
  CHECK(sigaction(SIGUSR1, &usr1, NULL) == 0);

  const char *self_path =
#ifdef __wasi__
      argv[0];
#else
      "/proc/self/exe";
#endif

  run_fork_pipe_case("pipe-write", 0);
  run_fork_pipe_case("pipe-writev", 1);
  run_fork_socket_case("sock-write", 0);
  run_fork_socket_case("sock-writev", 1);
  run_fork_socket_case("sock-send", 2);
  run_fork_socket_case("sock-stack-sendmsg", 3);
  run_fork_socket_case("sock-heap-sendmsg", 4);
  test_spawn_default_pipe(self_path);
  test_pipe_dispositions();
  test_socket_dispositions();
  printf("done usr1=%d\n", (int)usr1_hits);
  fflush(stdout);
  return 0;
}
