// Mini POSIX job-control shell conformance fixture over Waffle's patched wasi-libc.
// Built by tooling/test-wasi-libc.ts with -D_GNU_SOURCE, waffle-command-cwd.o and waffle-process.o,
// and run by tests/tty-libc.test.ts through the real runtime, broker, and Workers.
#include <errno.h>
#include <fcntl.h>
#include <pty.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

extern char **environ;

static int failures;
static volatile sig_atomic_t ttin_hits;
static volatile sig_atomic_t ttou_hits;
static volatile sig_atomic_t cont_hits;

#define CHECK(condition)                                                                   \
  do {                                                                                     \
    if (!(condition)) {                                                                    \
      fprintf(stderr, "FAIL line %d: %s (errno %d)\n", __LINE__, #condition, errno);       \
      failures++;                                                                          \
    }                                                                                      \
    errno = 0;                                                                             \
  } while (0)

static void on_sigttin(int sig) {
  (void)sig;
  ttin_hits++;
  errno = EPIPE; // Verify libc sets errno = EINTR after handler dispatch.
}

static void on_sigttou(int sig) {
  (void)sig;
  ttou_hits++;
  errno = EPIPE;
}

static void on_sigcont(int sig) {
  (void)sig;
  cont_hits++;
  errno = EPIPE;
}

static int read_byte(int fd, char *out) {
  for (;;) {
    ssize_t n = read(fd, out, 1);
    if (n == 1)
      return 0;
    if (n < 0 && errno == EINTR)
      continue;
    return -1;
  }
}

static int write_byte(int fd, char b) {
  for (;;) {
    ssize_t n = write(fd, &b, 1);
    if (n == 1)
      return 0;
    if (n < 0 && errno == EINTR)
      continue;
    return -1;
  }
}

static pid_t spawn_role(const char *self, const char *role, int slave_fd, int p2c_r, int c2p_w) {
  posix_spawn_file_actions_t actions;
  if (posix_spawn_file_actions_init(&actions) != 0)
    return -1;
  if (posix_spawn_file_actions_adddup2(&actions, slave_fd, 0) != 0 ||
      posix_spawn_file_actions_adddup2(&actions, slave_fd, 1) != 0 ||
      posix_spawn_file_actions_adddup2(&actions, p2c_r, 4) != 0 ||
      posix_spawn_file_actions_adddup2(&actions, c2p_w, 5) != 0) {
    posix_spawn_file_actions_destroy(&actions);
    return -1;
  }
  char *argv[] = {(char *)self, (char *)role, NULL};
  pid_t child = -1;
  int rc = posix_spawn(&child, self, &actions, NULL, argv, environ);
  posix_spawn_file_actions_destroy(&actions);
  if (rc != 0) {
    errno = rc;
    return -1;
  }
  return child;
}

// Role 1: foreground read -> ^Z (SIGTSTP) -> fg resume -> pipe sync -> bg read -> SIGTTIN -> fg resume -> read line.
static int role_fg_bg_worker(void) {
  (void)setpgid(0, 0);
  char go = 0;
  if (read_byte(4, &go) != 0 || go != 'G')
    return 10;
  if (write_byte(5, 'R') != 0)
    return 11;
  char line[64] = {0};
  ssize_t n = read(0, line, sizeof line - 1);
  if (n != 4 || memcmp(line, "fg1\n", 4) != 0)
    return 12;
  // Wait for parent to confirm WCONTINUED and reclaim foreground before doing a background read.
  if (write_byte(5, 'A') != 0)
    return 13;
  if (read_byte(4, &go) != 0 || go != 'B')
    return 14;
  memset(line, 0, sizeof line);
  n = read(0, line, sizeof line - 1);
  if (n != 11 || memcmp(line, "resumed-ok\n", 11) != 0)
    return 15;
  if (write_byte(5, 'D') != 0)
    return 16;
  return 0;
}

// Role 2: SIGCONT ignored or blocked control -> still stops on ^Z / SIGSTOP and continues.
static int role_cont_control(int block_cont) {
  (void)setpgid(0, 0);
  if (block_cont) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGCONT);
    if (sigprocmask(SIG_BLOCK, &set, NULL) != 0)
      return 20;
  } else {
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = SIG_IGN;
    if (sigaction(SIGCONT, &sa, NULL) != 0)
      return 21;
  }
  char go = 0;
  if (read_byte(4, &go) != 0 || go != 'G')
    return 22;
  if (write_byte(5, 'R') != 0)
    return 23;
  char line[32] = {0};
  ssize_t n = read(0, line, sizeof line - 1);
  if (n != 5 || memcmp(line, "done\n", 5) != 0)
    return 24;
  return 0;
}

// Role 3: caught SIGTTIN, SIGTTOU, SIGCONT handlers execute on EINTR across read/readv/write/writev/ioctl.
static int role_caught_eintr(void) {
  (void)setpgid(0, 0);
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sigemptyset(&sa.sa_mask);
  sa.sa_handler = on_sigttin;
  if (sigaction(SIGTTIN, &sa, NULL) != 0)
    return 30;
  sa.sa_handler = on_sigttou;
  if (sigaction(SIGTTOU, &sa, NULL) != 0)
    return 31;
  sa.sa_handler = on_sigcont;
  if (sigaction(SIGCONT, &sa, NULL) != 0)
    return 32;

  // Wait until parent sets TOSTOP and confirms we are in a background pgroup.
  char go = 0;
  if (read_byte(4, &go) != 0 || go != 'B')
    return 33;

  char buf[8] = {0};
  errno = 0;
  if (read(0, buf, sizeof buf) != -1 || errno != EINTR || ttin_hits != 1)
    return 34;

  struct iovec riov = {buf, sizeof buf};
  errno = 0;
  if (readv(0, &riov, 1) != -1 || errno != EINTR || ttin_hits != 2)
    return 35;

  const char msg[] = "bg";
  errno = 0;
  if (write(0, msg, 2) != -1 || errno != EINTR || ttou_hits != 1)
    return 36;

  struct iovec wiov = {(void *)msg, 2};
  errno = 0;
  if (writev(0, &wiov, 1) != -1 || errno != EINTR || ttou_hits != 2)
    return 37;

  errno = 0;
  if (ioctl(0, TCFLSH, TCIFLUSH) != -1 || errno != EINTR || ttou_hits != 3)
    return 38;

  // Reset SIGTTIN to default while still in background so read(0) deterministically stops us
  // with SIGTTIN inside the TTY wait path (no timing sleep). Parent then moves us to foreground,
  // buffers "ok!\n", and resumes us with SIGCONT -> caught SIGCONT wakes read(0) with EINTR and
  // runs on_sigcont without consuming the buffered bytes.
  struct sigaction dfl;
  memset(&dfl, 0, sizeof dfl);
  dfl.sa_handler = SIG_DFL;
  if (sigaction(SIGTTIN, &dfl, NULL) != 0)
    return 39;

  errno = 0;
  ssize_t r = read(0, buf, sizeof buf);
  if (r != -1 || errno != EINTR || cont_hits != 1)
    return 42;

  if (write_byte(5, 'C') != 0)
    return 43;
  // Next read must receive the "ok!\n" bytes that were already buffered before SIGCONT interrupted read(0).
  ssize_t r2 = read(0, buf, sizeof buf);
  if (r2 != 4 || memcmp(buf, "ok!\n", 4) != 0)
    return 44;
  // Wait for explicit parent release so child cannot exit before parent consumes WCONTINUED.
  if (read_byte(4, &go) != 0 || go != 'E')
    return 45;
  return 0;
}

static pid_t spawn_and_suspend_fg(const char *self, const char *role, int master, int slave,
                                  int *p2c_out, int *c2p_out) {
  int p2c[2] = {-1, -1};
  int c2p[2] = {-1, -1};
  CHECK(pipe2(p2c, O_CLOEXEC) == 0);
  CHECK(pipe2(c2p, O_CLOEXEC) == 0);
  pid_t child = spawn_role(self, role, slave, p2c[0], c2p[1]);
  CHECK(child > 0);
  close(p2c[0]);
  close(c2p[1]);
  CHECK(setpgid(child, child) == 0 || errno == EACCES);
  CHECK(tcsetpgrp(slave, child) == 0);
  CHECK(write_byte(p2c[1], 'G') == 0);
  char ready = 0;
  CHECK(read_byte(c2p[0], &ready) == 0 && ready == 'R');
  // Stop via ^Z (VSUSP -> SIGTSTP).
  CHECK(write(master, "\x1a", 1) == 1);
  int status = 0;
  CHECK(waitpid(child, &status, WUNTRACED) == child);
  CHECK(WIFSTOPPED(status) && WSTOPSIG(status) == SIGTSTP);
  *p2c_out = p2c[1];
  *c2p_out = c2p[0];
  return child;
}

static int run_cont_control_case(const char *self, int master, int slave, pid_t shell_pgid,
                                 const char *role, int reclaim_via_block) {
  int p2c_w = -1, c2p_r = -1;
  pid_t child = spawn_and_suspend_fg(self, role, master, slave, &p2c_w, &c2p_r);
  int status = 0;

  // Reclaim foreground TTY from background shell using either SIG_IGN or SIG_BLOCK on SIGTTOU.
  if (reclaim_via_block) {
    sigset_t block, prev;
    sigemptyset(&block);
    sigaddset(&block, SIGTTOU);
    CHECK(sigprocmask(SIG_BLOCK, &block, &prev) == 0);
    CHECK(tcsetpgrp(slave, shell_pgid) == 0);
    CHECK(sigprocmask(SIG_SETMASK, &prev, NULL) == 0);
  } else {
    struct sigaction ign, old;
    memset(&ign, 0, sizeof ign);
    ign.sa_handler = SIG_IGN;
    CHECK(sigaction(SIGTTOU, &ign, &old) == 0);
    CHECK(tcsetpgrp(slave, shell_pgid) == 0);
    CHECK(sigaction(SIGTTOU, &old, NULL) == 0);
  }

  // Hand foreground back, resume with SIGCONT, observe WIFCONTINUED, feed input, reap exit 0.
  CHECK(tcsetpgrp(slave, child) == 0);
  CHECK(kill(-child, SIGCONT) == 0);
  status = 0;
  CHECK(waitpid(child, &status, WCONTINUED) == child);
  CHECK(WIFCONTINUED(status));
  CHECK(write(master, "done\n", 5) == 5);
  status = 0;
  CHECK(waitpid(child, &status, 0) == child);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);

  // Reclaim foreground for next test.
  struct sigaction ign, old;
  memset(&ign, 0, sizeof ign);
  ign.sa_handler = SIG_IGN;
  CHECK(sigaction(SIGTTOU, &ign, &old) == 0);
  CHECK(tcsetpgrp(slave, shell_pgid) == 0);
  CHECK(sigaction(SIGTTOU, &old, NULL) == 0);

  close(p2c_w);
  close(c2p_r);
  return 0;
}

int main(int argc, char **argv) {
  if (argc > 1) {
    if (strcmp(argv[1], "fg-bg-worker") == 0)
      return role_fg_bg_worker();
    if (strcmp(argv[1], "cont-ignored") == 0)
      return role_cont_control(0);
    if (strcmp(argv[1], "cont-blocked") == 0)
      return role_cont_control(1);
    if (strcmp(argv[1], "caught-eintr") == 0)
      return role_caught_eintr();
    return 99;
  }

  // Become session leader and acquire a controlling PTY.
  pid_t shell_pgid = setsid();
  CHECK(shell_pgid == getpid());
  int master = -1, slave = -1;
  CHECK(openpty(&master, &slave, NULL, NULL, NULL) == 0);
  CHECK(ioctl(slave, TIOCSCTTY, 0) == 0);
  CHECK(tcgetpgrp(slave) == shell_pgid);
  CHECK(fcntl(master, F_SETFD, FD_CLOEXEC) == 0);
  CHECK(fcntl(slave, F_SETFD, FD_CLOEXEC) == 0);

  // 1. Full ^Z -> WUNTRACED -> bg reclaim (SIGTTOU ignored) -> bg SIGCONT -> WCONTINUED ->
  //    background read -> SIGTTIN -> fg reclaim -> transparent restart -> exit 0.
  {
    int p2c_w = -1, c2p_r = -1;
    pid_t child = spawn_and_suspend_fg(argv[0], "fg-bg-worker", master, slave, &p2c_w, &c2p_r);
    int status = 0;

    // Background shell reclaims foreground with SIGTTOU ignored.
    struct sigaction ign, old;
    memset(&ign, 0, sizeof ign);
    ign.sa_handler = SIG_IGN;
    CHECK(sigaction(SIGTTOU, &ign, &old) == 0);
    CHECK(tcsetpgrp(slave, shell_pgid) == 0);
    CHECK(sigaction(SIGTTOU, &old, NULL) == 0);

    // Hand foreground back and resume -> observe WIFCONTINUED cleanly while child's read waits.
    CHECK(tcsetpgrp(slave, child) == 0);
    CHECK(kill(-child, SIGCONT) == 0);
    status = 0;
    CHECK(waitpid(child, &status, WCONTINUED) == child);
    CHECK(WIFCONTINUED(status));
    CHECK(write(master, "fg1\n", 4) == 4);
    char ack = 0;
    CHECK(read_byte(c2p_r, &ack) == 0 && ack == 'A');

    // Reclaim foreground, stop+bg-resume child while pipe-blocked, observe WCONTINUED, then
    // release pipe so child attempts background read -> triggers SIGTTIN!
    CHECK(sigaction(SIGTTOU, &ign, &old) == 0);
    CHECK(tcsetpgrp(slave, shell_pgid) == 0);
    CHECK(sigaction(SIGTTOU, &old, NULL) == 0);
    CHECK(kill(-child, SIGSTOP) == 0);
    status = 0;
    CHECK(waitpid(child, &status, WUNTRACED) == child);
    CHECK(WIFSTOPPED(status) && WSTOPSIG(status) == SIGSTOP);
    CHECK(kill(-child, SIGCONT) == 0);
    status = 0;
    CHECK(waitpid(child, &status, WCONTINUED) == child);
    CHECK(WIFCONTINUED(status));
    CHECK(write_byte(p2c_w, 'B') == 0);
    status = 0;
    CHECK(waitpid(child, &status, WUNTRACED) == child);
    CHECK(WIFSTOPPED(status) && WSTOPSIG(status) == SIGTTIN);

    // Move child back to foreground, send SIGCONT, write line -> read transparently restarts!
    CHECK(tcsetpgrp(slave, child) == 0);
    CHECK(kill(-child, SIGCONT) == 0);
    status = 0;
    CHECK(waitpid(child, &status, WCONTINUED) == child);
    CHECK(WIFCONTINUED(status));
    CHECK(write(master, "resumed-ok\n", 11) == 11);
    char done = 0;
    CHECK(read_byte(c2p_r, &done) == 0 && done == 'D');
    status = 0;
    CHECK(waitpid(child, &status, 0) == child);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);

    // Reclaim foreground for next cases.
    CHECK(sigaction(SIGTTOU, &ign, &old) == 0);
    CHECK(tcsetpgrp(slave, shell_pgid) == 0);
    CHECK(sigaction(SIGTTOU, &old, NULL) == 0);
    close(p2c_w);
    close(c2p_r);
  }

  // 2. SIGCONT ignored + background shell reclaim via SIGTTOU blocked (sigprocmask).
  run_cont_control_case(argv[0], master, slave, shell_pgid, "cont-ignored", 1);

  // 3. SIGCONT blocked + background shell reclaim via SIGTTOU ignored.
  run_cont_control_case(argv[0], master, slave, shell_pgid, "cont-blocked", 0);

  // 4. Caught SIGTTIN / SIGTTOU / SIGCONT handlers execute on EINTR across read/readv/write/writev/ioctl.
  {
    struct termios t;
    CHECK(tcgetattr(slave, &t) == 0);
    t.c_lflag |= TOSTOP;
    CHECK(tcsetattr(slave, TCSANOW, &t) == 0);

    int p2c[2] = {-1, -1};
    int c2p[2] = {-1, -1};
    CHECK(pipe2(p2c, O_CLOEXEC) == 0);
    CHECK(pipe2(c2p, O_CLOEXEC) == 0);
    pid_t child = spawn_role(argv[0], "caught-eintr", slave, p2c[0], c2p[1]);
    CHECK(child > 0);
    close(p2c[0]);
    close(c2p[1]);
    CHECK(setpgid(child, child) == 0 || errno == EACCES);
    // Keep shell in foreground so child is in background pgroup!
    CHECK(tcgetpgrp(slave) == shell_pgid);
    CHECK(write_byte(p2c[1], 'B') == 0);

    // Wait for child to deterministically stop with SIGTTIN inside read(0) (causal barrier,
    // no sleep), move it to foreground, buffer ready input WHILE stopped, then continue with
    // SIGCONT -> caught SIGCONT handler runs, read returns EINTR without consuming the already-
    // buffered bytes, and child's next read consumes "ok!\n" intact.
    int status = 0;
    CHECK(waitpid(child, &status, WUNTRACED) == child);
    CHECK(WIFSTOPPED(status) && WSTOPSIG(status) == SIGTTIN);
    CHECK(tcsetpgrp(slave, child) == 0);
    CHECK(write(master, "ok!\n", 4) == 4);
    CHECK(kill(-child, SIGCONT) == 0);
    status = 0;
    CHECK(waitpid(child, &status, WCONTINUED) == child);
    CHECK(WIFCONTINUED(status));
    char step = 0;
    CHECK(read_byte(c2p[0], &step) == 0 && step == 'C');
    CHECK(write_byte(p2c[1], 'E') == 0);

    status = 0;
    CHECK(waitpid(child, &status, 0) == child);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);

    close(p2c[1]);
    close(c2p[0]);
  }

  // Ignore SIGHUP before closing our controlling PTY master so hangup doesn't terminate the shell.
  struct sigaction hup_ign;
  memset(&hup_ign, 0, sizeof hup_ign);
  hup_ign.sa_handler = SIG_IGN;
  CHECK(sigaction(SIGHUP, &hup_ign, NULL) == 0);
  close(slave);
  close(master);

  if (failures)
    printf("job-control-shell: %d failures\n", failures);
  else
    printf("job-control-shell: ok\n");
  return failures != 0;
}
