// S1b POSIX signal dispatch conformance fixture.
// Built identically natively on Linux (the oracle) and for Waffle against the
// patched wasi-libc sysroot with exnref SjLj, waffle-process.o, and waffle-sockets.o.
// The parent signals each spawned child over pipe barriers so it is deterministic
// under load on Linux, Bun, Chromium, Firefox, and WebKit.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <setjmp.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
static const char *self_path;

static void say(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  vfprintf(stdout, fmt, ap);
  va_end(ap);
  fflush(stdout);
}

static void fail_at(const char *msg, int line) {
  fprintf(stderr, "FAIL line %d: %s (errno=%d %s)\n", line, msg, errno, strerror(errno));
  fflush(stderr);
  _exit(2);
}

#define CHECK(cond) do { if (!(cond)) fail_at(#cond, __LINE__); } while (0)

static void sleep_ms(long ms) {
  struct timespec ts = {ms / 1000, (ms % 1000) * 1000000L};
  nanosleep(&ts, NULL);
}

static pid_t spawn_child(const char *role, int fd1, int fd2) {
  char b1[32], b2[32];
  snprintf(b1, sizeof b1, "%d", fd1);
  snprintf(b2, sizeof b2, "%d", fd2);
  char *argv[] = {(char *)self_path, (char *)role, b1, b2, NULL};
  pid_t child = -1;
  int rc = posix_spawn(&child, self_path, NULL, NULL, argv, environ);
  CHECK(rc == 0 && child > 0);
  return child;
}

static void reap(pid_t child) {
  int st = 0;
  pid_t r;
  while ((r = waitpid(child, &st, 0)) < 0 && errno == EINTR) {}
  CHECK(r == child && WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

static void signal_child_until_exit(pid_t child) {
  int st = 0;
  pid_t r;
  while ((r = waitpid(child, &st, WNOHANG)) == 0) {
    (void)kill(child, SIGUSR1);
    sleep_ms(10);
  }
  CHECK(r == child && WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

static int poll_readable(int fd, int timeout_ms) {
  struct pollfd pfd = {.fd = fd, .events = POLLIN};
  return poll(&pfd, 1, timeout_ms) > 0;
}

// ---- Handlers ---------------------------------------------------------------

static volatile sig_atomic_t usr1_count;
static volatile sig_atomic_t usr2_count;
static volatile sig_atomic_t nested_order[4];
static volatile sig_atomic_t nested_len;
static volatile sig_atomic_t siginfo_signo;
static volatile sig_atomic_t ack_fd = -1;
static sigjmp_buf jump_env;
static volatile sig_atomic_t jump_code;
static struct sockaddr_in *probe_sockaddr;
static socklen_t *probe_socklen;
static volatile sig_atomic_t probe_close_fd = -1;
static volatile sig_atomic_t probe_saw_valid_addr;

static void on_usr1_probe_addr(int sig) {
  (void)sig;
  usr1_count++;
  if (probe_sockaddr && probe_socklen &&
      probe_sockaddr->sin_family == AF_INET &&
      *probe_socklen >= sizeof(struct sockaddr_in)) {
    probe_saw_valid_addr++;
  }
  int fd = (int)probe_close_fd;
  if (fd >= 0) {
    probe_close_fd = -1;
    (void)close(fd);
  }
}

static void on_usr1_count(int sig) {
  (void)sig;
  usr1_count++;
}

static void on_usr1_ack(int sig) {
  (void)sig;
  usr1_count++;
  int fd = (int)ack_fd;
  if (fd >= 0) {
    ack_fd = -1;
    ssize_t ignored = write(fd, "a", 1);
    (void)ignored;
  }
}

static void on_usr2_record(int sig) {
  (void)sig;
  usr2_count++;
  if (nested_len < 4) nested_order[nested_len++] = 2;
}

static void on_usr1_nested(int sig) {
  (void)sig;
  usr1_count++;
  if (nested_len < 4) nested_order[nested_len++] = 1;
  raise(SIGUSR2);
  if (nested_len < 4) nested_order[nested_len++] = 3;
}

static void on_usr1_jump(int sig) {
  (void)sig;
  usr1_count++;
  siglongjmp(jump_env, (int)jump_code);
}

static void on_usr1_siginfo(int sig, siginfo_t *info, void *uctx) {
  (void)sig;
  (void)uctx;
  usr1_count++;
  siginfo_signo = info ? info->si_signo : -1;
}

static void install_handler(int sig, void (*fn)(int), int flags) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = fn;
  sa.sa_flags = flags;
  sigemptyset(&sa.sa_mask);
  CHECK(sigaction(sig, &sa, NULL) == 0);
}

// ---- Child roles (parent signals child) -------------------------------------

static int child_main(int argc, char **argv) {
  CHECK(argc == 4);
  const char *role = argv[1];
  int fd1 = atoi(argv[2]);
  int fd2 = atoi(argv[3]);

  if (!strcmp(role, "pipe-no-restart")) {
    install_handler(SIGUSR1, on_usr1_count, 0);
    usr1_count = 0;
    CHECK(write(fd1, "r", 1) == 1);
    char ch = 0;
    errno = 0;
    ssize_t r = read(fd2, &ch, 1);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  no-restart: r=%zd eintr=%d handled=%d\n", r, errno == EINTR, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "pipe-sa-restart")) {
    ack_fd = fd1;
    install_handler(SIGUSR1, on_usr1_ack, SA_RESTART);
    usr1_count = 0;
    CHECK(write(fd1, "r", 1) == 1);
    char ch = 0;
    ssize_t r = read(fd2, &ch, 1);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  sa-restart: r=%zd ch=%c handled=%d\n", r, ch, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "pipe-read-longjmp")) {
    install_handler(SIGUSR1, on_usr1_jump, 0);
    usr1_count = 0;
    jump_code = 33;
    int j = sigsetjmp(jump_env, 1);
    if (j == 0) {
      CHECK(write(fd1, "r", 1) == 1);
      char ch = 0;
      ssize_t ignored = read(fd2, &ch, 1);
      (void)ignored;
      CHECK(0);
    }
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  read-longjmp: j=%d handled=%d\n", j, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "waitpid-child-sleep")) {
    char ch = 0;
    ssize_t ignored = read(fd1, &ch, 1);
    (void)ignored;
    return 0;
  }
  if (!strcmp(role, "waitpid-no-restart")) {
    install_handler(SIGUSR1, on_usr1_count, 0);
    usr1_count = 0;
    pid_t gc = spawn_child("waitpid-child-sleep", fd2, -1);
    CHECK(write(fd1, "r", 1) == 1);
    int st = 0;
    errno = 0;
    pid_t wr = waitpid(gc, &st, 0);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    CHECK(kill(gc, SIGKILL) == 0);
    CHECK(waitpid(gc, &st, 0) == gc);
    say("  waitpid no-restart: wr=%d eintr=%d handled=%d\n", (int)wr, errno == EINTR, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "waitpid-sa-restart")) {
    ack_fd = fd1;
    install_handler(SIGUSR1, on_usr1_ack, SA_RESTART);
    usr1_count = 0;
    pid_t gc = spawn_child("waitpid-child-sleep", fd2, -1);
    CHECK(write(fd1, "r", 1) == 1);
    int st = 0;
    pid_t wr = waitpid(gc, &st, 0);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  waitpid sa-restart: same=%d exited=%d handled=%d\n",
        wr == gc, WIFEXITED(st) && WEXITSTATUS(st) == 0, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "cpu-loop")) {
    install_handler(SIGUSR1, on_usr1_count, 0);
    usr1_count = 0;
    CHECK(write(fd1, "r", 1) == 1);
    volatile unsigned long spins = 0;
    do {
      if (spins == 0) usr1_count = 0;
      spins++;
    } while (usr1_count == 0);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  delivered=%d spun=%d\n", usr1_count > 0, spins > 0 ? 1 : 0);
    return 0;
  }
  if (!strcmp(role, "pause")) {
    install_handler(SIGUSR1, on_usr1_count, 0);
    usr1_count = 0;
    CHECK(write(fd1, "r", 1) == 1);
    errno = 0;
    int pr = pause();
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  pause: rc=%d eintr=%d handled=%d\n", pr, errno == EINTR, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "poll-sa-restart")) {
    install_handler(SIGUSR1, on_usr1_count, SA_RESTART);
    usr1_count = 0;
    CHECK(write(fd1, "r", 1) == 1);
    struct pollfd pfd = {.fd = fd2, .events = POLLIN};
    errno = 0;
    int pr = poll(&pfd, 1, 5000);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  poll sa-restart: rc=%d eintr=%d handled=%d\n", pr, errno == EINTR, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "recvmsg-untimed-sa-restart")) {
    ack_fd = fd1;
    install_handler(SIGUSR1, on_usr1_ack, SA_RESTART);
    usr1_count = 0;
    CHECK(write(fd1, "r", 1) == 1);
    char b1[3] = {0}, b2[3] = {0};
    struct iovec iov[2] = {{b1, 2}, {b2, 2}};
    struct msghdr msg;
    memset(&msg, 0, sizeof msg);
    msg.msg_iov = iov;
    msg.msg_iovlen = 2;
    msg.msg_flags = 99;
    ssize_t nr = recvmsg(fd2, &msg, 0);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  recvmsg untimed sa-restart: n=%zd data=%s%s flags=%d handled=%d\n",
        nr, b1, b2, msg.msg_flags, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "recvmsg-timed-sa-restart")) {
    install_handler(SIGUSR1, on_usr1_count, SA_RESTART);
    usr1_count = 0;
    struct timeval tv = {.tv_sec = 5, .tv_usec = 0};
    CHECK(setsockopt(fd2, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv) == 0);
    CHECK(write(fd1, "r", 1) == 1);
    char b1[3] = {0}, b2[3] = {0};
    struct iovec iov[2] = {{b1, 2}, {b2, 2}};
    struct msghdr msg;
    memset(&msg, 0, sizeof msg);
    msg.msg_iov = iov;
    msg.msg_iovlen = 2;
    errno = 0;
    ssize_t tr = recvmsg(fd2, &msg, 0);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  recvmsg timed sa-restart: n=%zd eintr=%d handled=%d\n",
        tr, errno == EINTR, usr1_count > 0);
    return 0;
  }
  if (!strcmp(role, "accept-recvfrom-sa-restart")) {
    ack_fd = fd1;
    install_handler(SIGUSR1, on_usr1_ack, SA_RESTART);
    usr1_count = 0;
    CHECK(write(fd1, "r", 1) == 1);
    struct sockaddr_in peer;
    memset(&peer, 0, sizeof peer);
    socklen_t peer_len = sizeof peer;
    int conn = accept4(fd2, (struct sockaddr *)&peer, &peer_len, SOCK_CLOEXEC);
    CHECK(conn >= 0);
    int accept_ok = (peer.sin_family == AF_INET && peer_len >= sizeof(struct sockaddr_in));
    struct sockaddr_in from;
    memset(&from, 0, sizeof from);
    socklen_t from_len = sizeof from;
    char buf[5] = {0};
    ssize_t n = recvfrom(conn, buf, 4, 0, (struct sockaddr *)&from, &from_len);
    CHECK(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
    say("  accept4+recvfrom sa-restart: accept_ok=%d n=%zd data=%s handled=%d\n",
        accept_ok, n, buf, usr1_count > 0);
    close(conn);
    return 0;
  }
  if (!strcmp(role, "rollback-probe")) {
    struct sigaction act, old, after;
    memset(&act, 0, sizeof act);
    act.sa_handler = on_usr1_count;
    sigemptyset(&act.sa_mask);
    errno = 0;
    CHECK(sigaction(SIGTERM, &act, &old) == -1 && errno == EIO);
    memset(&after, 0, sizeof after);
    CHECK(sigaction(SIGTERM, NULL, &after) == 0);
    CHECK(after.sa_handler == SIG_IGN);
    return 0;
  }
  if (!strcmp(role, "sockaddr-defer-probe")) {
    install_handler(SIGUSR1, on_usr1_probe_addr, 0);
    struct sockaddr_in peer;
    memset(&peer, 0, sizeof peer);
    socklen_t peer_len = sizeof peer;
    probe_sockaddr = &peer;
    probe_socklen = &peer_len;
    probe_close_fd = -1;
    probe_saw_valid_addr = 0;
    usr1_count = 0;
    int conn = accept4(fd1, (struct sockaddr *)&peer, &peer_len, 0);
    CHECK(conn >= 0);
    CHECK(usr1_count == 1 && probe_saw_valid_addr == 1);
    CHECK(peer.sin_family == AF_INET && peer_len == sizeof(struct sockaddr_in));

    struct sockaddr_in from;
    memset(&from, 0, sizeof from);
    socklen_t from_len = sizeof from;
    probe_sockaddr = &from;
    probe_socklen = &from_len;
    probe_close_fd = conn;
    probe_saw_valid_addr = 0;
    usr1_count = 0;
    char buf[5] = {0};
    ssize_t n = recvfrom(conn, buf, 4, 0, (struct sockaddr *)&from, &from_len);
    CHECK(n == 4 && !memcmp(buf, "DATA", 4));
    CHECK(usr1_count == 1 && probe_saw_valid_addr == 1);
    CHECK(from.sin_family == AF_INET && from_len == sizeof(struct sockaddr_in));
    return 0;
  }
  return 3;
}

// ---- Parent driver cases ----------------------------------------------------

static void case_pipe_restart_matrix(void) {
  say("pipe read restart matrix\n");
  int ready[2], data[2];
  CHECK(pipe(ready) == 0 && pipe(data) == 0);

  pid_t c1 = spawn_child("pipe-no-restart", ready[1], data[0]);
  char byte = 0;
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  signal_child_until_exit(c1);

  pid_t c2 = spawn_child("pipe-sa-restart", ready[1], data[0]);
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  while (!poll_readable(ready[0], 10)) {
    CHECK(kill(c2, SIGUSR1) == 0);
  }
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'a');
  CHECK(write(data[1], "K", 1) == 1);
  reap(c2);

  pid_t c3 = spawn_child("pipe-read-longjmp", ready[1], data[0]);
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  signal_child_until_exit(c3);

  pid_t c4 = spawn_child("waitpid-no-restart", ready[1], data[0]);
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  signal_child_until_exit(c4);

  pid_t c5 = spawn_child("waitpid-sa-restart", ready[1], data[0]);
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  while (!poll_readable(ready[0], 10)) {
    CHECK(kill(c5, SIGUSR1) == 0);
  }
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'a');
  CHECK(write(data[1], "G", 1) == 1);
  reap(c5);

  close(ready[0]); close(ready[1]);
  close(data[0]); close(data[1]);
}

static void case_cpu_loop_delivery(void) {
  say("cpu loop checkpoint delivery\n");
  int ready[2];
  CHECK(pipe(ready) == 0);
  pid_t c = spawn_child("cpu-loop", ready[1], -1);
  char byte = 0;
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  signal_child_until_exit(c);
  close(ready[0]); close(ready[1]);
}

static void case_sigsuspend_and_siglongjmp(void) {
  say("sigsuspend and siglongjmp\n");
  sigset_t usr1_set, usr2_set, empty_set, cur_set;
  sigemptyset(&usr1_set); sigaddset(&usr1_set, SIGUSR1);
  sigemptyset(&usr2_set); sigaddset(&usr2_set, SIGUSR2);
  sigemptyset(&empty_set);

  // 3a. sigsuspend normal return restores previous mask.
  install_handler(SIGUSR1, on_usr1_count, 0);
  CHECK(sigprocmask(SIG_SETMASK, &usr1_set, NULL) == 0);
  usr1_count = 0;
  CHECK(raise(SIGUSR1) == 0);
  errno = 0;
  int sr = sigsuspend(&empty_set);
  CHECK(sigprocmask(SIG_SETMASK, NULL, &cur_set) == 0);
  say("  sigsuspend normal: rc=%d eintr=%d handled=%d restored=%d\n",
      sr, errno == EINTR, (int)usr1_count, sigismember(&cur_set, SIGUSR1));

  // 3b. sigsuspend + siglongjmp(..., savemask=0) skips oldMask restoration.
  install_handler(SIGUSR1, on_usr1_jump, SA_NODEFER);
  CHECK(sigprocmask(SIG_SETMASK, &usr1_set, NULL) == 0);
  usr1_count = 0;
  jump_code = 11;
  int j1 = sigsetjmp(jump_env, 0);
  if (j1 == 0) {
    CHECK(raise(SIGUSR1) == 0);
    sigsuspend(&usr2_set);
    CHECK(0);
  }
  CHECK(sigprocmask(SIG_SETMASK, NULL, &cur_set) == 0);
  say("  sigsuspend longjmp: j=%d usr1_blk=%d usr2_blk=%d\n",
      j1, sigismember(&cur_set, SIGUSR1), sigismember(&cur_set, SIGUSR2));

  // 3c. sigsetjmp(jb, 1) + siglongjmp restores saved mask and subsequent signals still dispatch.
  install_handler(SIGUSR1, on_usr1_jump, 0);
  CHECK(sigprocmask(SIG_SETMASK, &usr2_set, NULL) == 0);
  usr1_count = 0;
  jump_code = 22;
  int j2 = sigsetjmp(jump_env, 1);
  if (j2 == 0) {
    CHECK(raise(SIGUSR1) == 0);
    CHECK(0);
  }
  CHECK(sigprocmask(SIG_SETMASK, NULL, &cur_set) == 0);
  install_handler(SIGUSR1, on_usr1_count, 0);
  usr1_count = 0;
  CHECK(raise(SIGUSR1) == 0);
  say("  sigsetjmp restore: j=%d usr1_blk=%d usr2_blk=%d after_raise=%d\n",
      j2, sigismember(&cur_set, SIGUSR1), sigismember(&cur_set, SIGUSR2), (int)usr1_count);

  CHECK(sigprocmask(SIG_SETMASK, &empty_set, NULL) == 0);

  // 3d. pause() wakes on async SIGUSR1 and returns -1/EINTR.
  int ready[2];
  CHECK(pipe(ready) == 0);
  pid_t c = spawn_child("pause", ready[1], -1);
  char byte = 0;
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  signal_child_until_exit(c);
  close(ready[0]); close(ready[1]);
}

static void case_nested_signals(void) {
  say("nested signal delivery\n");
  usr1_count = 0;
  usr2_count = 0;
  nested_len = 0;
  install_handler(SIGUSR1, on_usr1_nested, 0);
  install_handler(SIGUSR2, on_usr2_record, 0);
  CHECK(raise(SIGUSR1) == 0);
  say("  counts=%d,%d order=%d,%d,%d\n",
      (int)usr1_count, (int)usr2_count,
      (int)nested_order[0], (int)nested_order[1], (int)nested_order[2]);
}

static void case_nohand_and_buffered_sockets(void) {
  say("nohand poll and buffered recvmsg\n");
  int ready[2], sv[2];
  CHECK(pipe(ready) == 0 && socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);

  // 5a. poll() is NOHAND -> returns EINTR even with SA_RESTART.
  pid_t c1 = spawn_child("poll-sa-restart", ready[1], sv[0]);
  char byte = 0;
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  signal_child_until_exit(c1);

  // 5b. Untimed 2-iovec buffered recvmsg() with SA_RESTART restarts and scatters payload.
  pid_t c2 = spawn_child("recvmsg-untimed-sa-restart", ready[1], sv[0]);
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  while (!poll_readable(ready[0], 10)) {
    CHECK(kill(c2, SIGUSR1) == 0);
  }
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'a');
  CHECK(send(sv[1], "WXYZ", 4, 0) == 4);
  reap(c2);

  // 5c. Timed 2-iovec buffered recvmsg() (SO_RCVTIMEO) is NOHAND -> returns EINTR even with SA_RESTART.
  pid_t c3 = spawn_child("recvmsg-timed-sa-restart", ready[1], sv[0]);
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  signal_child_until_exit(c3);

  // 5d. accept4(addr) + recvfrom(addr) with SA_RESTART restart cleanly and decode peer sockaddr.
  int srv = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(srv >= 0);
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof sin);
  sin.sin_family = AF_INET;
  sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  sin.sin_port = 0;
  CHECK(bind(srv, (struct sockaddr *)&sin, sizeof sin) == 0);
  CHECK(listen(srv, 4) == 0);
  socklen_t slen = sizeof sin;
  CHECK(getsockname(srv, (struct sockaddr *)&sin, &slen) == 0);

  pid_t c4 = spawn_child("accept-recvfrom-sa-restart", ready[1], srv);
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'r');
  while (!poll_readable(ready[0], 10)) {
    CHECK(kill(c4, SIGUSR1) == 0);
  }
  CHECK(read(ready[0], &byte, 1) == 1 && byte == 'a');
  int cli = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(cli >= 0);
  CHECK(connect(cli, (struct sockaddr *)&sin, sizeof sin) == 0);
  CHECK(send(cli, "PING", 4, 0) == 4);
  reap(c4);
  close(cli);
  close(srv);

  close(ready[0]); close(ready[1]);
  close(sv[0]); close(sv[1]);
}

static void case_siginfo_and_chld_flags(void) {
  say("siginfo and chld flags\n");
  struct sigaction sa, old, got;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = on_usr1_siginfo;
  sa.sa_flags = SA_SIGINFO;
  sigemptyset(&sa.sa_mask);
  CHECK(sigaction(SIGUSR1, &sa, NULL) == 0);
  usr1_count = 0;
  siginfo_signo = 0;
  CHECK(raise(SIGUSR1) == 0);
  say("  siginfo: handled=%d signo=%d\n", (int)usr1_count, (int)siginfo_signo);

  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_usr1_count;
  sa.sa_flags = SA_RESETHAND;
  sigemptyset(&sa.sa_mask);
  CHECK(sigaction(SIGUSR1, &sa, NULL) == 0);
  usr1_count = 0;
  CHECK(raise(SIGUSR1) == 0);
  memset(&got, 0, sizeof got);
  CHECK(sigaction(SIGUSR1, NULL, &got) == 0);
  say("  resethand usr1: handled=%d reset_dfl=%d\n", (int)usr1_count, got.sa_handler == SIG_DFL);

  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_usr1_count;
  sa.sa_flags = SA_RESETHAND | SA_NOCLDSTOP | SA_NOCLDWAIT;
  sigemptyset(&sa.sa_mask);
  CHECK(sigaction(SIGCHLD, &sa, &old) == 0);
  usr1_count = 0;
  CHECK(raise(SIGCHLD) == 0);
  memset(&got, 0, sizeof got);
  CHECK(sigaction(SIGCHLD, NULL, &got) == 0);
  say("  chld resethand: handled=%d dfl=%d nocldstop=%d nocldwait=%d\n",
      (int)usr1_count,
      got.sa_handler == SIG_DFL,
      (got.sa_flags & SA_NOCLDSTOP) != 0,
      (got.sa_flags & SA_NOCLDWAIT) != 0);
  CHECK(sigaction(SIGCHLD, &old, NULL) == 0);
}

int main(int argc, char **argv) {
#ifdef __wasi__
  self_path = argv[0];
#else
  self_path = "/proc/self/exe";
#endif
  if (argc > 1) return child_main(argc, argv);
  case_pipe_restart_matrix();
  case_cpu_loop_delivery();
  case_sigsuspend_and_siglongjmp();
  case_nested_signals();
  case_nohand_and_buffered_sockets();
  case_siginfo_and_chld_flags();
  say("done\n");
  return 0;
}
