// Phase 1 fork-child buffered sendmsg() SIGPIPE landing regression.
// Proves that both small stack-gathered and large heap-allocated multi-iovec sendmsg()
// calls onto a closed socketpair in a fork() child latch SIGPIPE landing, bypass host
// handler dispatch (even with __waffle_signal_dispatch exported), free temp allocations,
// and land cleanly via __waffle_fork_longjmp() with WTERMSIG == SIGPIPE.
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t usr1_seen;

static void on_usr1(int sig) {
  (void)sig;
  usr1_seen++;
}

static void fail(const char *msg, int line) {
  fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", line, msg, errno);
  fflush(stderr);
  _exit(2);
}

#define CHECK(cond) do { if (!(cond)) fail(#cond, __LINE__); } while (0)

static void run_case(const char *label, size_t chunk_len) {
  int sv[2];
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  CHECK(close(sv[1]) == 0);

  char *a = malloc(chunk_len);
  char *b = malloc(chunk_len);
  CHECK(a != NULL && b != NULL);
  memset(a, 'A', chunk_len);
  memset(b, 'B', chunk_len);

  pid_t child = fork();
  if (child == 0) {
    struct iovec iov[2] = {{a, chunk_len}, {b, chunk_len}};
    struct msghdr msg;
    memset(&msg, 0, sizeof msg);
    msg.msg_iov = iov;
    msg.msg_iovlen = 2;
    (void)sendmsg(sv[0], &msg, 0);
    // Must never reach here: fatal SIGPIPE must land via __waffle_fork_longjmp().
    _exit(99);
  }
  CHECK(child > 0);
  int st = 0;
  CHECK(waitpid(child, &st, 0) == child);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGPIPE);
  free(a);
  free(b);
  CHECK(close(sv[0]) == 0);
  printf("%s: signaled=%d term=%d\n", label, WIFSIGNALED(st) ? 1 : 0, WTERMSIG(st));
}

int main(void) {
  // Link sigaction so __waffle_signal_dispatch is exported on this binary.
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_usr1;
  sigemptyset(&sa.sa_mask);
  CHECK(sigaction(SIGUSR1, &sa, NULL) == 0);

  // Small (stack-gathered <= 4096 B) and large (heap-allocated > 4096 B) multi-iovec sendmsg.
  run_case("stack-sendmsg", 16);
  run_case("heap-sendmsg", 4096);
  printf("parent-alive usr1=%d\n", (int)usr1_seen);
  fflush(stdout);
  return 0;
}
