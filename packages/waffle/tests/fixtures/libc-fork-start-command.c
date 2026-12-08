// Real-Worker E2E C guest shaped like Git's start_command() (run-command.c).
// Exercises Waffle's opt-in fork() profile: child routine swaps, descriptor
// closing/dup2/FD_CLOEXEC notify pipe, chdir + waffle-command-cwd.o successor,
// signal resets & mask restoration, execve/execvp ENOEXEC/ENOENT retries,
// error-struct pipe + _exit(1), parent state/spawn_error/lock preservation,
// exact descriptor table (missing fd 0), abort() -> SIGABRT, run_handler
// epilogue landing, child kill(self/0/other), blocked+raised SIGINT across
// fork+exec, and nested fork() -> EAGAIN.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"

__attribute__((import_module("runtime_proc"), import_name("spawn_error")))
extern int32_t __waffle_test_spawn_error(int32_t pid, char *buf, uint32_t cap);

// Record initial cwd before main() to prove waffle-command-cwd.o ran before ctors.
static char ctor_cwd_buf[256];

__attribute__((constructor)) static void capture_ctor_cwd(void) {
  if (!getcwd(ctor_cwd_buf, sizeof ctor_cwd_buf))
    ctor_cwd_buf[0] = '\0';
}

static uintptr_t current_sp(void) {
  uintptr_t sp;
  __asm__ volatile(".globaltype __stack_pointer, i32\n\t"
                   "global.get __stack_pointer\n\t"
                   "local.set %0"
                   : "=r"(sp));
  return sp;
}

static int read_spawn_error_slot(char *out, size_t cap) {
  int32_t len = __waffle_test_spawn_error(0, out, (uint32_t)(cap - 1u));
  if (len < 0)
    return -1;
  size_t n = (size_t)len < cap - 1u ? (size_t)len : cap - 1u;
  out[n] = '\0';
  return len;
}

// Git-style die/error/warn routines swapped in the child after fork().
static void parent_die(const char *msg) { (void)msg; }
static void parent_error(const char *msg) { (void)msg; }
static void parent_warn(const char *msg) { (void)msg; }
static void child_die(const char *msg) { (void)msg; }
static void child_error(const char *msg) { (void)msg; }
static void child_warn(const char *msg) { (void)msg; }

static void (*die_routine)(const char *) = parent_die;
static void (*error_routine)(const char *) = parent_error;
static void (*warn_routine)(const char *) = parent_warn;

struct child_err {
  int err;
  int step;
};

static volatile sig_atomic_t child_handler_hits = 0;

static void child_sigusr1_count(int sig) {
  (void)sig;
  child_handler_hits++;
}

static void child_epilogue_handler(int sig) {
  (void)sig;
  // SIGTERM is blocked by this handler's sa_mask and has SIG_DFL. Raising it
  // here leaves it pending until run_handler's mask-restore epilogue unblocks it,
  // which must return +1 and land via check_fork_landing().
  raise(SIGTERM);
}

static void child_abrt_returning_handler(int sig) {
  (void)sig;
  child_handler_hits++;
}

static void child_sigaction_dfl_handler(int sig) {
  (void)sig;
  // SIGTERM is pending and unblocked with HANDLE disposition while SIGUSR1 runs.
  // Resetting SIGTERM to SIG_DFL must return +1 and land via check_fork_landing().
  struct sigaction dfl;
  memset(&dfl, 0, sizeof dfl);
  dfl.sa_handler = SIG_DFL;
  sigaction(SIGTERM, &dfl, NULL);
  _exit(98);
}

static void write_file_text(const char *path, const char *text, mode_t mode) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, mode);
  check(fd >= 0, "open write_file_text");
  size_t len = strlen(text);
  check(write(fd, text, len) == (ssize_t)len, "write_file_text");
  check(close(fd) == 0, "close write_file_text");
  check(chmod(path, mode) == 0, "chmod write_file_text");
}

static int run_successor(int argc, char **argv) {
  const char *mode = argv[1];

  if (strcmp(mode, "successor-cwd") == 0) {
    char main_cwd[256];
    check(getcwd(main_cwd, sizeof main_cwd) != NULL, "successor getcwd");
    // Verify signals were reset and mask restored in child before exec.
    sigset_t mask;
    sigemptyset(&mask);
    check(sigprocmask(SIG_SETMASK, NULL, &mask) == 0, "successor sigprocmask");
    check(sigismember(&mask, SIGUSR2) == 0, "successor SIGUSR2 unblocked");
    struct sigaction sa;
    check(sigaction(SIGUSR1, NULL, &sa) == 0, "successor sigaction");
    check(sa.sa_handler == SIG_DFL, "successor SIGUSR1 SIG_DFL");
    say("ctor=%s main=%s arg=%s\n", ctor_cwd_buf, main_cwd,
        argc > 2 ? argv[2] : "");
    return 0;
  }

  if (strcmp(mode, "check-lock") == 0) {
    int fd = open(argv[2], O_RDWR);
    check(fd >= 0, "check-lock open");
    struct flock fl;
    memset(&fl, 0, sizeof fl);
    fl.l_type = F_WRLCK;
    fl.l_whence = SEEK_SET;
    fl.l_start = 0;
    fl.l_len = 64;
    check(fcntl(fd, F_GETLK, &fl) == 0, "check-lock F_GETLK");
    check(fl.l_type == F_WRLCK, "parent record lock survived child close");
    close(fd);
    return 0;
  }

  if (strcmp(mode, "check-no-stdin") == 0) {
    errno = 0;
    check(fcntl(0, F_GETFD) == -1 && errno == EBADF, "missing fd 0 stayed missing");
    check(fcntl(1, F_GETFD) == 0, "fd 1 preserved");
    return 0;
  }

  if (strcmp(mode, "check-pending-sigint") == 0) {
    sigset_t pend;
    sigemptyset(&pend);
    check(sigpending(&pend) == 0, "successor sigpending");
    check(sigismember(&pend, SIGINT) == 1, "SIGINT pending across fork+exec");
    say("pending-sigint: 1\n");
    sigset_t unblk;
    sigemptyset(&unblk);
    sigaddset(&unblk, SIGINT);
    sigprocmask(SIG_UNBLOCK, &unblk, NULL);
    // Must have been terminated by SIGINT on unblock.
    return 99;
  }

  if (strcmp(mode, "interpreter-retry") == 0) {
    say("interp-retry: %s %s\n", argc > 2 ? argv[2] : "", argc > 3 ? argv[3] : "");
    return 0;
  }

  check(0, "unknown successor mode");
  return 1;
}

static void read_all_pipe(int fd, char *buf, size_t cap) {
  size_t total = 0;
  while (total + 1u < cap) {
    ssize_t n = read(fd, buf + total, cap - 1u - total);
    check(n >= 0, "read_all_pipe");
    if (n == 0)
      break;
    total += (size_t)n;
  }
  buf[total] = '\0';
}

static void check_signaled_reap(pid_t pid, int expected_sig, const char *label) {
  int status = 0;
  check(waitpid(pid, &status, 0) == pid, label);
  check(WIFSIGNALED(status) && WTERMSIG(status) == expected_sig, label);
}

int main(int argc, char **argv) {
  const char *no_start_target = NULL;
  const char *bad_wasm_target = NULL;
  if (argc >= 2 && strcmp(argv[1], "--enoexec-targets") == 0) {
    check(argc >= 4, "missing --enoexec-targets paths");
    no_start_target = argv[2];
    bad_wasm_target = argv[3];
  } else if (argc > 1) {
    return run_successor(argc, argv);
  }

  const char *self = argv[0];
  const char *slash = strrchr(self, '/');
  check(slash != NULL, "self path is absolute");
  char self_dir[256];
  size_t dlen = (size_t)(slash - self);
  snprintf(self_dir, sizeof self_dir, "%.*s", (int)(dlen ? dlen : 1u),
           dlen ? self : "/");
  const char *self_base = slash + 1;

  // Set up workspace directories and fixtures.
  char work[128];
  snprintf(work, sizeof work, "/tmp/waffle-fork-%ld", (long)getpid());
  check(mkdir(work, 0755) == 0, "mkdir work");
  char parent_dir[160], child_sub[192], non_wasm[192], lock_path[192];
  snprintf(parent_dir, sizeof parent_dir, "%s/parent-dir", work);
  snprintf(child_sub, sizeof child_sub, "%s/child-sub", parent_dir);
  snprintf(non_wasm, sizeof non_wasm, "%s/not-a-wasm", work);
  snprintf(lock_path, sizeof lock_path, "%s/lock.dat", work);
  check(mkdir(parent_dir, 0755) == 0, "mkdir parent_dir");
  check(mkdir(child_sub, 0755) == 0, "mkdir child_sub");
  char pmarker[224], cmarker[224];
  snprintf(pmarker, sizeof pmarker, "%s/parent-marker.txt", parent_dir);
  snprintf(cmarker, sizeof cmarker, "%s/sub-marker.txt", child_sub);
  write_file_text(pmarker, "from-parent-dir", 0644);
  write_file_text(cmarker, "from-child-sub", 0644);
  write_file_text(non_wasm, "not a wasm binary\n", 0644);
  write_file_text(lock_path, "lock-payload-0123456789", 0644);

  // 1. Seed parent's spawn_error(0) diagnostic slot before fork.
  {
    char *bad_argv[] = {"/no/such/seeded-parent-target", NULL};
    char *bad_env[] = {NULL};
    errno = 0;
    check(execve("/no/such/seeded-parent-target", bad_argv, bad_env) == -1 &&
              errno == ENOENT,
          "seed parent spawn_error");
  }
  char parent_diag[256];
  int diag_len = read_spawn_error_slot(parent_diag, sizeof parent_diag);
  check(diag_len > 0, "parent spawn_error seeded");

  // 2. Git start_command happy path: routine swap, cwd inheritance + child chdir,
  //    dup2 + FD_CLOEXEC notify pipe, signal reset/mask restore, ENOEXEC retry
  //    (+ optional no-_start target), execvp successor with waffle-command-cwd.o.
  check(chdir(parent_dir) == 0, "parent chdir");
  {
    sigset_t blk;
    sigemptyset(&blk);
    sigaddset(&blk, SIGUSR2);
    check(sigprocmask(SIG_BLOCK, &blk, NULL) == 0, "parent block SIGUSR2");
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = child_sigusr1_count;
    check(sigaction(SIGUSR1, &sa, NULL) == 0, "parent handle SIGUSR1");

    int notify_pipe[2], out_pipe[2];
    check(pipe2(notify_pipe, O_CLOEXEC) == 0, "notify pipe2");
    check(pipe(out_pipe) == 0, "out pipe");

    char *heap = malloc(256);
    check(heap != NULL, "parent heap");
    memset(heap, 0x42, 256);
    uintptr_t sp_before = current_sp();
    char path_env[512];
    snprintf(path_env, sizeof path_env, "%s/missing-bin:%s", work, self_dir);
    check(setenv("PATH", path_env, 1) == 0, "setenv PATH");

    errno = 73;
    pid_t child = fork();
    if (child == 0) {
      die_routine = child_die;
      error_routine = child_error;
      warn_routine = child_warn;
      memset(heap, 0xee, 256);

      // Verify inherited cwd and relative open.
      char cbuf[256];
      check(getcwd(cbuf, sizeof cbuf) != NULL && strcmp(cbuf, parent_dir) == 0,
            "child inherited parent cwd");
      int mfd = open("parent-marker.txt", O_RDONLY);
      check(mfd >= 0, "child open relative parent-marker");
      char mbuf[32] = {0};
      check(read(mfd, mbuf, 15) == 15 && strcmp(mbuf, "from-parent-dir") == 0,
            "child read relative parent-marker");
      close(mfd);

      // Relative chdir + relative open in child.
      check(chdir("child-sub") == 0, "child relative chdir");
      int sfd = open("sub-marker.txt", O_RDONLY);
      check(sfd >= 0, "child open relative sub-marker");
      char sbuf[32] = {0};
      check(read(sfd, sbuf, 14) == 14 && strcmp(sbuf, "from-child-sub") == 0,
            "child read relative sub-marker");
      close(sfd);

      // Redirect stdout and drop unused ends; notify_pipe[1] keeps FD_CLOEXEC.
      check(dup2(out_pipe[1], 1) == 1, "child dup2 stdout");
      close(out_pipe[0]);
      close(out_pipe[1]);
      close(notify_pipe[0]);

      // Reset signals and restore empty mask.
      struct sigaction dfl;
      memset(&dfl, 0, sizeof dfl);
      dfl.sa_handler = SIG_DFL;
      check(sigaction(SIGUSR1, &dfl, NULL) == 0, "child reset SIGUSR1");
      sigset_t empty;
      sigemptyset(&empty);
      check(sigprocmask(SIG_SETMASK, &empty, NULL) == 0, "child restore mask");

      // EACCES / ENOEXEC retries (also mutate child spawn_error slot).
      char *bad_argv[] = {non_wasm, NULL};
      char *bad_env[] = {NULL};
      errno = 0;
      check(execve(non_wasm, bad_argv, bad_env) == -1 && errno == EACCES,
            "child execve non-exec EACCES");
      if (no_start_target != NULL) {
        char *ns_argv[] = {(char *)no_start_target, NULL};
        errno = 0;
        check(execve(no_start_target, ns_argv, bad_env) == -1 && errno == ENOEXEC,
              "child execve no-_start ENOEXEC");
      }
      if (bad_wasm_target != NULL) {
        char *bw_argv[] = {(char *)bad_wasm_target, NULL};
        errno = 0;
        check(execve(bad_wasm_target, bw_argv, bad_env) == -1 && errno == ENOEXEC,
              "child execve bad-wasm ENOEXEC");
      }

      // Retry via execvp (skips missing-bin, finds self_base in self_dir).
      char *ok_argv[] = {(char *)self_base, "successor-cwd", "from-git-shape", NULL};
      execvp(self_base, ok_argv);

      struct child_err ce = {errno, 1};
      (void)write(notify_pipe[1], &ce, sizeof ce);
      _exit(1);
    }

    int saved_errno = errno;
    check(child > 0, "start_command fork pid");
    check(saved_errno == 73, "parent errno preserved");
    check(current_sp() == sp_before, "parent sp preserved");
    check(die_routine == parent_die && error_routine == parent_error &&
              warn_routine == parent_warn,
          "parent routines preserved");
    for (int i = 0; i < 256; i++)
      check((unsigned char)heap[i] == 0x42, "parent heap preserved");
    free(heap);

    char pcwd[256];
    check(getcwd(pcwd, sizeof pcwd) != NULL && strcmp(pcwd, parent_dir) == 0,
          "parent cwd preserved");
    char after_diag[256];
    check(read_spawn_error_slot(after_diag, sizeof after_diag) == diag_len &&
              strcmp(after_diag, parent_diag) == 0,
          "parent spawn_error diagnostic preserved");

    close(notify_pipe[1]);
    close(out_pipe[1]);
    struct child_err ce;
    check(read(notify_pipe[0], &ce, sizeof ce) == 0, "notify pipe EOF on exec");
    close(notify_pipe[0]);

    char out_buf[512];
    read_all_pipe(out_pipe[0], out_buf, sizeof out_buf);
    close(out_pipe[0]);

    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "start_command successor exit 0");

    char expected_line[512];
    snprintf(expected_line, sizeof expected_line,
             "ctor=%s main=%s arg=from-git-shape\n", child_sub, child_sub);
    check(strcmp(out_buf, expected_line) == 0, "successor cwd/ctor output match");

    // Restore parent signals for remaining tests.
    sigset_t empty;
    sigemptyset(&empty);
    check(sigprocmask(SIG_SETMASK, &empty, NULL) == 0, "parent unmask");
    struct sigaction dfl;
    memset(&dfl, 0, sizeof dfl);
    dfl.sa_handler = SIG_DFL;
    check(sigaction(SIGUSR1, &dfl, NULL) == 0, "parent reset SIGUSR1");
    say("start_command: ok\n");
  }

  // 3. Missing path with slash -> error struct on notify pipe + _exit(1).
  {
    int notify_pipe[2];
    check(pipe2(notify_pipe, O_CLOEXEC) == 0, "err notify pipe2");
    pid_t child = fork();
    if (child == 0) {
      close(notify_pipe[0]);
      char *miss_argv[] = {"/no/such/git-subcommand", NULL};
      char *miss_env[] = {NULL};
      execve("/no/such/git-subcommand", miss_argv, miss_env);
      struct child_err ce = {errno, 2};
      check(write(notify_pipe[1], &ce, sizeof ce) == (ssize_t)sizeof ce,
            "write child_err");
      _exit(1);
    }
    close(notify_pipe[1]);
    struct child_err ce = {0, 0};
    check(read(notify_pipe[0], &ce, sizeof ce) == (ssize_t)sizeof ce,
          "read child_err");
    close(notify_pipe[0]);
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 1,
          "missing target exit 1");
    check(ce.err == ENOENT && ce.step == 2, "child_err ENOENT step 2");
    say("error-pipe: ENOENT\n");
  }

  // 4. POSIX record lock preserved on child close.
  {
    int lock_fd = open(lock_path, O_RDWR);
    check(lock_fd >= 0, "open lock_fd");
    struct flock fl;
    memset(&fl, 0, sizeof fl);
    fl.l_type = F_WRLCK;
    fl.l_whence = SEEK_SET;
    fl.l_start = 0;
    fl.l_len = 64;
    check(fcntl(lock_fd, F_SETLK, &fl) == 0, "parent F_SETLK");

    pid_t closer = fork();
    if (closer == 0) {
      check(close(lock_fd) == 0, "child close lock_fd");
      _exit(0);
    }
    int status = 0;
    check(waitpid(closer, &status, 0) == closer && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "closer exit 0");

    pid_t checker = fork();
    if (checker == 0) {
      char *chk_argv[] = {(char *)self, "check-lock", lock_path, NULL};
      char *chk_env[] = {NULL};
      execve(self, chk_argv, chk_env);
      _exit(99);
    }
    check(waitpid(checker, &status, 0) == checker && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "lock checker exit 0");
    close(lock_fd);
    say("record-lock: preserved\n");
  }

  // 5. Exact descriptor table: missing fd 0 stays missing.
  {
    pid_t child = fork();
    if (child == 0) {
      close(0);
      char *argv0[] = {(char *)self, "check-no-stdin", NULL};
      char *env0[] = {NULL};
      execve(self, argv0, env0);
      _exit(99);
    }
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "exact table missing fd 0");
    say("exact-table: ok\n");
  }

  // 6. abort() in child -> WIFSIGNALED(SIGABRT) (default, blocked+ignored, returning handler).
  {
    pid_t c1 = fork();
    if (c1 == 0)
      abort();
    check_signaled_reap(c1, SIGABRT, "abort default SIGABRT");

    pid_t c2 = fork();
    if (c2 == 0) {
      sigset_t ab;
      sigemptyset(&ab);
      sigaddset(&ab, SIGABRT);
      sigprocmask(SIG_BLOCK, &ab, NULL);
      struct sigaction ign;
      memset(&ign, 0, sizeof ign);
      ign.sa_handler = SIG_IGN;
      sigaction(SIGABRT, &ign, NULL);
      abort();
    }
    check_signaled_reap(c2, SIGABRT, "abort blocked+ignored SIGABRT");

    pid_t c3 = fork();
    if (c3 == 0) {
      struct sigaction h;
      memset(&h, 0, sizeof h);
      h.sa_handler = child_abrt_returning_handler;
      sigaction(SIGABRT, &h, NULL);
      abort();
    }
    check_signaled_reap(c3, SIGABRT, "abort returning-handler SIGABRT");
    say("abort: SIGABRT\n");
  }

  // 7. run_handler mask-restore epilogue landing.
  {
    pid_t child = fork();
    if (child == 0) {
      struct sigaction sa;
      memset(&sa, 0, sizeof sa);
      sa.sa_handler = child_epilogue_handler;
      sigemptyset(&sa.sa_mask);
      sigaddset(&sa.sa_mask, SIGTERM);
      check(sigaction(SIGUSR1, &sa, NULL) == 0, "epilogue sigaction");
      raise(SIGUSR1);
      _exit(99);
    }
    check_signaled_reap(child, SIGTERM, "run_handler epilogue SIGTERM");
    say("epilogue-landing: SIGTERM\n");
  }

  // 8. Child kill(getpid(), sig), kill(0, sig), and kill(other, sig) -> EPERM.
  {
    pid_t c1 = fork();
    if (c1 == 0) {
      check(kill(getpid(), 0) == 0, "child kill(self, 0)");
      check(kill(0, 0) == 0, "child kill(0, 0)");
      errno = 0;
      check(kill(getppid(), 0) == -1 && errno == EPERM, "child kill(ppid, 0) EPERM");
      errno = 0;
      check(kill(getppid(), SIGTERM) == -1 && errno == EPERM,
            "child kill(ppid, SIGTERM) EPERM");
      errno = 0;
      check(kill(-1, SIGTERM) == -1 && errno == EPERM, "child kill(-1) EPERM");
      errno = 0;
      check(kill(-1, 999) == -1 && errno == EPERM, "child kill(-1, invalid) EPERM");
      errno = 0;
      check(kill(-getpid(), 999) == -1 && errno == EPERM, "child kill(-self, invalid) EPERM");
      errno = 0;
      check(kill(getppid(), 999) == -1 && errno == EPERM, "child kill(ppid, invalid) EPERM");
      errno = 0;
      check(kill(getpid(), 999) == -1 && errno == EINVAL, "child kill(self, invalid) EINVAL");
      errno = 0;
      check(kill(0, 999) == -1 && errno == EINVAL, "child kill(0, invalid) EINVAL");

      // Immediate self-kill handled signal dispatch (#1061).
      child_handler_hits = 0;
      struct sigaction sa;
      memset(&sa, 0, sizeof sa);
      sa.sa_handler = child_sigusr1_count;
      check(sigaction(SIGUSR1, &sa, NULL) == 0, "child kill sigaction");
      check(kill(getpid(), SIGUSR1) == 0 && child_handler_hits == 1,
            "child kill(self, SIGUSR1) immediate dispatch");
      check(kill(0, SIGUSR1) == 0 && child_handler_hits == 2,
            "child kill(0, SIGUSR1) immediate dispatch");
      _exit(0);
    }
    int status = 0;
    check(waitpid(c1, &status, 0) == c1 && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "child kill probes+handled exit 0");

    pid_t c2 = fork();
    if (c2 == 0) {
      kill(getpid(), SIGTERM);
      _exit(99);
    }
    check_signaled_reap(c2, SIGTERM, "child kill(self, SIGTERM)");

    pid_t c3 = fork();
    if (c3 == 0) {
      kill(0, SIGUSR2);
      _exit(99);
    }
    check_signaled_reap(c3, SIGUSR2, "child kill(0, SIGUSR2)");
    say("child-kill: ok\n");
  }

  // 9. Blocked + raised SIGINT across fork + exec.
  {
    int sig_pipe[2];
    check(pipe(sig_pipe) == 0, "sigint pipe");
    pid_t child = fork();
    if (child == 0) {
      check(dup2(sig_pipe[1], 1) == 1, "sigint dup2 stdout");
      close(sig_pipe[0]);
      close(sig_pipe[1]);
      sigset_t s;
      sigemptyset(&s);
      sigaddset(&s, SIGINT);
      check(sigprocmask(SIG_BLOCK, &s, NULL) == 0, "child block SIGINT");
      check(raise(SIGINT) == 0, "child raise blocked SIGINT");
      char *argv_i[] = {(char *)self, "check-pending-sigint", NULL};
      char *env_i[] = {NULL};
      execve(self, argv_i, env_i);
      _exit(99);
    }
    close(sig_pipe[1]);
    char sig_out[64];
    read_all_pipe(sig_pipe[0], sig_out, sizeof sig_out);
    close(sig_pipe[0]);
    check_signaled_reap(child, SIGINT, "blocked+raised SIGINT across fork+exec");
    check(strcmp(sig_out, "pending-sigint: 1\n") == 0, "successor saw pending SIGINT");
    say("%spending-sigint-reap: SIGINT\n", sig_out);
  }

  // 10. Nested fork() -> EAGAIN followed by landing and subsequent parent fork.
  {
    pid_t child = fork();
    if (child == 0) {
      errno = 0;
      check(fork() == -1 && errno == EAGAIN, "nested fork EAGAIN");
      _exit(19);
    }
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 19,
          "nested fork child exit 19");
    pid_t next = fork();
    if (next == 0)
      _exit(23);
    check(waitpid(next, &status, 0) == next && WIFEXITED(status) &&
              WEXITSTATUS(status) == 23,
          "post-nested fork exit 23");
    say("nested-fork: EAGAIN\n");
  }

  // 11. Child-mode execvp PATH failure & retry contract:
  //     (a) ENOEXEC candidate followed by caller-side interpreter retry,
  //     (b) empty PATH component (leading, double, trailing) resolving relative to child cwd,
  //     (c) EACCES surviving later ENOENT misses.
  {
    if (no_start_target != NULL) {
      const char *ns_slash = strrchr(no_start_target, '/');
      check(ns_slash != NULL, "no_start_target is absolute");
      char ns_dir[256];
      size_t ns_dlen = (size_t)(ns_slash - no_start_target);
      snprintf(ns_dir, sizeof ns_dir, "%.*s", (int)(ns_dlen ? ns_dlen : 1u),
               ns_dlen ? no_start_target : "/");
      const char *ns_base = ns_slash + 1;

      int interp_pipe[2];
      check(pipe(interp_pipe) == 0, "interp pipe");
      pid_t child = fork();
      if (child == 0) {
        check(dup2(interp_pipe[1], 1) == 1, "interp dup2 stdout");
        close(interp_pipe[0]);
        close(interp_pipe[1]);
        // self_dir also has a runnable candidate with the same basename (ns_base),
        // proving execvp stops searching PATH immediately on ENOEXEC.
        char pbuf[512];
        snprintf(pbuf, sizeof pbuf, "%s:%s", ns_dir, self_dir);
        check(setenv("PATH", pbuf, 1) == 0, "interp setenv PATH");
        char *first_argv[] = {(char *)ns_base, "script-arg", NULL};
        errno = 0;
        check(execvp(ns_base, first_argv) == -1 && errno == ENOEXEC,
              "child execvp ENOEXEC before interpreter retry");
        char *interp_argv[] = {(char *)self, "interpreter-retry", (char *)ns_base, "script-arg",
                               NULL};
        char *interp_env[] = {NULL};
        execve(self, interp_argv, interp_env);
        _exit(99);
      }
      close(interp_pipe[1]);
      char interp_out[128];
      read_all_pipe(interp_pipe[0], interp_out, sizeof interp_out);
      close(interp_pipe[0]);
      int status = 0;
      check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
                WEXITSTATUS(status) == 0,
            "interp retry exit 0");
      char expected_interp[128];
      snprintf(expected_interp, sizeof expected_interp, "interp-retry: %s script-arg\n", ns_base);
      check(strcmp(interp_out, expected_interp) == 0, "interp retry output match");
    }

    // Empty PATH components (leading, double colon, trailing) resolve relative to child cwd.
    static const char *const empty_paths[] = {
        ":/no-such-leading",
        "/no-such-a::/no-such-b",
        "/no-such-trailing:",
    };
    static const char *const empty_labels[] = {"lead", "mid", "trail"};
    for (int i = 0; i < 3; i++) {
      int rel_pipe[2];
      check(pipe(rel_pipe) == 0, "rel empty PATH pipe");
      pid_t child = fork();
      if (child == 0) {
        check(dup2(rel_pipe[1], 1) == 1, "rel dup2 stdout");
        close(rel_pipe[0]);
        close(rel_pipe[1]);
        check(chdir("/rel-dir") == 0, "child chdir /rel-dir");
        check(setenv("PATH", empty_paths[i], 1) == 0, "child setenv empty PATH");
        char *rel_argv[] = {"rel-cmd", "successor-cwd", (char *)empty_labels[i], NULL};
        execvp("rel-cmd", rel_argv);
        _exit(99);
      }
      close(rel_pipe[1]);
      char rel_out[256];
      read_all_pipe(rel_pipe[0], rel_out, sizeof rel_out);
      close(rel_pipe[0]);
      int status = 0;
      check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
                WEXITSTATUS(status) == 0,
            "empty PATH component exit 0");
      char expected_rel[256];
      snprintf(expected_rel, sizeof expected_rel, "ctor=/rel-dir main=/rel-dir arg=%s\n",
               empty_labels[i]);
      check(strcmp(rel_out, expected_rel) == 0, "empty PATH component output match");
    }

    // EACCES in an earlier PATH entry survives later ENOENT misses.
    char eacces_dir[192], empty_dir[192], blocked_file[224];
    snprintf(eacces_dir, sizeof eacces_dir, "%s/eacces-dir", work);
    snprintf(empty_dir, sizeof empty_dir, "%s/empty-dir", work);
    snprintf(blocked_file, sizeof blocked_file, "%s/blocked-tool", eacces_dir);
    check(mkdir(eacces_dir, 0755) == 0, "mkdir eacces_dir");
    check(mkdir(empty_dir, 0755) == 0, "mkdir empty_dir");
    write_file_text(blocked_file, "non-executable payload\n", 0644);
    int eacces_pipe[2];
    check(pipe2(eacces_pipe, O_CLOEXEC) == 0, "eacces pipe2");
    pid_t child = fork();
    if (child == 0) {
      close(eacces_pipe[0]);
      char pbuf[512];
      snprintf(pbuf, sizeof pbuf, "%s:%s", eacces_dir, empty_dir);
      check(setenv("PATH", pbuf, 1) == 0, "setenv eacces PATH");
      char *b_argv[] = {"blocked-tool", NULL};
      execvp("blocked-tool", b_argv);
      struct child_err ce = {errno, 3};
      check(write(eacces_pipe[1], &ce, sizeof ce) == (ssize_t)sizeof ce, "write eacces child_err");
      _exit(1);
    }
    close(eacces_pipe[1]);
    struct child_err ce = {0, 0};
    check(read(eacces_pipe[0], &ce, sizeof ce) == (ssize_t)sizeof ce, "read eacces child_err");
    close(eacces_pipe[0]);
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 1,
          "eacces child exit 1");
    check(ce.err == EACCES && ce.step == 3, "execvp EACCES survived later ENOENT");
    say("execvp-path: ok\n");
  }

  // 12. Child-mode sigprocmask unmasking a blocked pending terminating signal -> landing.
  {
    pid_t child = fork();
    if (child == 0) {
      sigset_t term;
      sigemptyset(&term);
      sigaddset(&term, SIGTERM);
      check(sigprocmask(SIG_BLOCK, &term, NULL) == 0, "child block SIGTERM");
      check(raise(SIGTERM) == 0, "child raise blocked SIGTERM");
      sigset_t pend;
      sigemptyset(&pend);
      check(sigpending(&pend) == 0 && sigismember(&pend, SIGTERM) == 1,
            "child SIGTERM pending while blocked");
      sigprocmask(SIG_UNBLOCK, &term, NULL);
      _exit(99);
    }
    check_signaled_reap(child, SIGTERM, "child sigprocmask unmask SIGTERM");
    say("child-sigprocmask-unmask: SIGTERM\n");
  }

  // 13. Child-mode sigaction resetting a pending unblocked signal to SIG_DFL -> landing.
  {
    pid_t child = fork();
    if (child == 0) {
      sigset_t both;
      sigemptyset(&both);
      sigaddset(&both, SIGUSR1);
      sigaddset(&both, SIGTERM);
      check(sigprocmask(SIG_BLOCK, &both, NULL) == 0, "child block SIGUSR1+SIGTERM");
      struct sigaction sa_usr1, sa_term;
      memset(&sa_usr1, 0, sizeof sa_usr1);
      memset(&sa_term, 0, sizeof sa_term);
      sa_usr1.sa_handler = child_sigaction_dfl_handler;
      sa_term.sa_handler = child_sigusr1_count;
      check(sigaction(SIGUSR1, &sa_usr1, NULL) == 0, "child install SIGUSR1 handler");
      check(sigaction(SIGTERM, &sa_term, NULL) == 0, "child install SIGTERM handler");
      check(raise(SIGUSR1) == 0, "child raise blocked SIGUSR1");
      check(raise(SIGTERM) == 0, "child raise blocked SIGTERM");
      // Unblocking dispatches SIGUSR1 first while SIGTERM stays pending & unblocked;
      // child_sigaction_dfl_handler resets SIGTERM to SIG_DFL and must land immediately.
      sigprocmask(SIG_UNBLOCK, &both, NULL);
      _exit(99);
    }
    check_signaled_reap(child, SIGTERM, "child sigaction SIG_DFL SIGTERM");
    say("child-sigaction-dfl: SIGTERM\n");
  }

  return 0;
}
