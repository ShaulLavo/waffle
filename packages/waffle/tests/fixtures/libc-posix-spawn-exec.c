// End-to-end POSIX spawn & exec suite for Waffle's shared libc.
// Built both natively on Linux (oracle) and against the patched wasi-libc
// sysroot with waffle-command-cwd.o, waffle-process.o and waffle-locks.o;
// both builds must print identical output (libc-posix-spawn-exec.expected).
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"

static volatile sig_atomic_t handled_sig = 0;

static void on_sig(int sig) { handled_sig = sig; }

static int run_child(int argc, char **argv) {
  const char *mode = argv[1];

  if (strcmp(mode, "basic") == 0) {
    const char *v = getenv("SPAWN_KEY");
    const char *q = getenv("SPAWN_QUOTE");
    say("basic: argc=%d arg2=%s env=%s quote=%s\n", argc,
        argc > 2 ? argv[2] : "", v ? v : "", q ? q : "");
    return 42;
  }

  if (strcmp(mode, "actions") == 0) {
    char cwd[256];
    check(getcwd(cwd, sizeof cwd) != NULL, "child getcwd");
    const char *slash = strrchr(cwd, '/');
    const char *base = slash ? slash + 1 : cwd;
    int fd7_closed = (fcntl(7, F_GETFD) < 0 && errno == EBADF);
    int fd8_closed = (fcntl(8, F_GETFD) < 0 && errno == EBADF);
    int fd9_closed = (fcntl(9, F_GETFD) < 0 && errno == EBADF);
    say("actions-out: cwd=%s closed=%d,%d,%d\n", base, fd7_closed, fd8_closed,
        fd9_closed);
    return 0;
  }

  if (strcmp(mode, "fchdir") == 0) {
    char cwd[256];
    check(getcwd(cwd, sizeof cwd) != NULL, "fchdir child getcwd");
    const char *slash = strrchr(cwd, '/');
    const char *base = slash ? slash + 1 : cwd;
    say("fchdir: cwd=%s\n", base);
    return 0;
  }

  if (strcmp(mode, "selfdup") == 0) {
    int pfd = atoi(argv[2]);
    int dupfd = atoi(argv[3]);
    int dropfd = atoi(argv[4]);
    check(fcntl(pfd, F_GETFD) == 0, "selfdup cleared cloexec");
    check(fcntl(dupfd, F_GETFD) == 0, "dup2 target open");
    check(fcntl(dropfd, F_GETFD) < 0 && errno == EBADF, "cloexec dropped");
    const char *msg1 = "A";
    const char *msg2 = "B";
    check(write(pfd, msg1, 1) == 1, "write selfdup");
    check(write(dupfd, msg2, 1) == 1, "write dup2");
    return 0;
  }

  if (strcmp(mode, "signals") == 0) {
    sigset_t mask;
    sigemptyset(&mask);
    check(sigprocmask(SIG_SETMASK, NULL, &mask) == 0, "child sigprocmask");
    struct sigaction sa_int, sa_usr1, sa_term;
    check(sigaction(SIGINT, NULL, &sa_int) == 0, "sigaction SIGINT");
    check(sigaction(SIGUSR1, NULL, &sa_usr1) == 0, "sigaction SIGUSR1");
    check(sigaction(SIGTERM, NULL, &sa_term) == 0, "sigaction SIGTERM");
    say("signals: hup=%d usr2=%d int_ign=%d usr1_dfl=%d term_dfl=%d\n",
        sigismember(&mask, SIGHUP), sigismember(&mask, SIGUSR2),
        sa_int.sa_handler == SIG_IGN, sa_usr1.sa_handler == SIG_DFL,
        sa_term.sa_handler == SIG_DFL);
    return 0;
  }

  if (strcmp(mode, "spawnp") == 0) {
    say("spawnp: ok %s\n", argc > 2 ? argv[2] : "");
    return 0;
  }

  if (strcmp(mode, "exec-chain-1") == 0) {
    const char *self = argv[2];
    const char *self_base = argv[3];
    const char *subdir = argv[4];
    const char *path_val = argv[5];
    char pid_str[32];
    snprintf(pid_str, sizeof pid_str, "%ld", (long)getpid());
    // Failed execve must return -1/ENOENT without killing the caller.
    char *bad_argv[] = {"missing", NULL};
    char *bad_env[] = {NULL};
    errno = 0;
    check(execve("/definitely-missing-execve-target", bad_argv, bad_env) == -1 &&
              errno == ENOENT,
          "execve ENOENT");
    say("exec-fail: ENOENT\n");
    // Open one CLOEXEC fd and one inherited fd before chaining execle.
    int keep = open("exec-keep.txt", O_RDWR | O_CREAT | O_TRUNC, 0644);
    int drop = open("exec-drop.txt", O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    check(keep >= 0 && drop >= 0, "open exec fds");
    check(write(keep, "kept", 4) == 4, "write keep");
    char keep_str[16], drop_str[16];
    snprintf(keep_str, sizeof keep_str, "%d", keep);
    snprintf(drop_str, sizeof drop_str, "%d", drop);
    char path_env[1024];
    snprintf(path_env, sizeof path_env, "PATH=%s", path_val);
    char *next_env[] = {"EXEC_KEY=from-execle", path_env, NULL};
    execle(self, self, "exec-chain-2", self, self_base, subdir, pid_str,
           keep_str, drop_str, (char *)NULL, next_env);
    check(0, "execle failed");
  }

  if (strcmp(mode, "exec-chain-2") == 0) {
    const char *self = argv[2];
    const char *self_base = argv[3];
    const char *subdir = argv[4];
    long orig_pid = atol(argv[5]);
    int keep = atoi(argv[6]);
    int drop = atoi(argv[7]);
    check((long)getpid() == orig_pid, "execle kept pid");
    const char *ek = getenv("EXEC_KEY");
    check(ek != NULL && strcmp(ek, "from-execle") == 0, "execle env");
    check(fcntl(drop, F_GETFD) < 0 && errno == EBADF, "exec dropped cloexec");
    char buf[8] = {0};
    check(lseek(keep, 0, SEEK_SET) == 0 && read(keep, buf, 4) == 4 &&
              strcmp(buf, "kept") == 0,
          "exec kept non-cloexec fd");
    close(keep);
    say("execle: ok\n");
    execl(self, self, "exec-chain-3", self, self_base, subdir, argv[5],
          (char *)NULL);
    check(0, "execl failed");
  }

  if (strcmp(mode, "exec-chain-3") == 0) {
    const char *self = argv[2];
    const char *self_base = argv[3];
    const char *subdir = argv[4];
    long orig_pid = atol(argv[5]);
    check((long)getpid() == orig_pid, "execl kept pid");
    check(chdir(subdir) == 0, "chdir before execv");
    say("execl: ok\n");
    char *next_argv[] = {(char *)self, "exec-chain-4", (char *)self_base,
                         argv[5], NULL};
    execv(self, next_argv);
    check(0, "execv failed");
  }

  if (strcmp(mode, "exec-chain-4") == 0) {
    const char *self_base = argv[2];
    long orig_pid = atol(argv[3]);
    check((long)getpid() == orig_pid, "execv kept pid");
    char cwd[256];
    check(getcwd(cwd, sizeof cwd) != NULL, "execv getcwd");
    const char *slash = strrchr(cwd, '/');
    const char *base = slash ? slash + 1 : cwd;
    say("execv: cwd=%s\n", base);
    char *next_argv[] = {(char *)self_base, "exec-chain-5", (char *)self_base,
                         argv[3], NULL};
    execvp(self_base, next_argv);
    check(0, "execvp failed");
  }

  if (strcmp(mode, "exec-chain-5") == 0) {
    const char *self_base = argv[2];
    long orig_pid = atol(argv[3]);
    check((long)getpid() == orig_pid, "execvp kept pid");
    say("execvp: ok\n");
    execlp(self_base, self_base, "exec-chain-6", argv[3], (char *)NULL);
    check(0, "execlp failed");
  }

  if (strcmp(mode, "exec-chain-6") == 0) {
    long orig_pid = atol(argv[2]);
    check((long)getpid() == orig_pid, "execlp kept pid");
    say("execlp: ok\n");
    return 0;
  }

  check(0, "unknown child mode");
  return 1;
}

static void split_self(const char *self, char *dir_out, size_t dir_cap,
                       char *base_out, size_t base_cap) {
  const char *slash = strrchr(self, '/');
  check(slash != NULL, "self path is absolute");
  size_t dlen = (size_t)(slash - self);
  if (dlen == 0) {
    snprintf(dir_out, dir_cap, "/");
  } else {
    check(dlen < dir_cap, "dir fits");
    memcpy(dir_out, self, dlen);
    dir_out[dlen] = '\0';
  }
  snprintf(base_out, base_cap, "%s", slash + 1);
}

int main(int argc, char **argv) {
  if (argc > 1)
    return run_child(argc, argv);

  const char *self = argv[0];
  char self_dir[256], self_base[128];
  split_self(self, self_dir, sizeof self_dir, self_base, sizeof self_base);

  char work[128];
  snprintf(work, sizeof work, "/tmp/waffle-s1c-%ld", (long)getpid());
  check(mkdir(work, 0755) == 0, "mkdir work");
  char sub1[160], sub2[160], noexec_dir[160], noexec_cmd[192], out_file[192];
  snprintf(sub1, sizeof sub1, "%s/sub1", work);
  snprintf(sub2, sizeof sub2, "%s/sub2", work);
  snprintf(noexec_dir, sizeof noexec_dir, "%s/noexec", work);
  snprintf(noexec_cmd, sizeof noexec_cmd, "%s/blocked_cmd", noexec_dir);
  snprintf(out_file, sizeof out_file, "%s/rel-out.txt", sub1);
  check(mkdir(sub1, 0755) == 0, "mkdir sub1");
  check(mkdir(sub2, 0755) == 0, "mkdir sub2");
  check(mkdir(noexec_dir, 0755) == 0, "mkdir noexec");
  int nf = open(noexec_cmd, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  check(nf >= 0, "create non-exec file");
  close(nf);
  check(chdir(work) == 0, "chdir work");

  // 1. Basic posix_spawn with argv, env (including quotes & backslashes), exit status.
  {
    pid_t child = -1;
    char *cargv[] = {(char *)self, "basic", "hello\"world", NULL};
    char *cenv[] = {"SPAWN_KEY=val1", "SPAWN_QUOTE=a\"b\\c", NULL};
    int rc = posix_spawn(&child, self, NULL, NULL, cargv, cenv);
    check(rc == 0 && child > 0, "basic posix_spawn");
    int status = 0;
    check(waitpid(child, &status, 0) == child, "wait basic");
    check(WIFEXITED(status) && WEXITSTATUS(status) == 42, "basic exit 42");
    say("basic-wait: 42\n");
  }

  // 2. Ordered file_actions: addchdir_np, addopen, adddup2, addclose, addclosefrom_np.
  {
    int extra8 = open("extra8.txt", O_RDWR | O_CREAT | O_TRUNC, 0644);
    int extra9 = open("extra9.txt", O_RDWR | O_CREAT | O_TRUNC, 0644);
    check(extra8 >= 0 && extra9 >= 0, "open extras");
    check(dup2(extra8, 8) == 8 && dup2(extra9, 9) == 9, "dup2 8,9");
    close(extra8);
    close(extra9);

    posix_spawn_file_actions_t fa;
    check(posix_spawn_file_actions_init(&fa) == 0, "fa init");
    check(posix_spawn_file_actions_addchdir_np(&fa, sub1) == 0, "addchdir");
    check(posix_spawn_file_actions_addopen(&fa, 7, "rel-out.txt",
                                           O_WRONLY | O_CREAT | O_TRUNC,
                                           0644) == 0,
          "addopen");
    check(posix_spawn_file_actions_adddup2(&fa, 7, 1) == 0, "adddup2");
    check(posix_spawn_file_actions_addclose(&fa, 7) == 0, "addclose");
    check(posix_spawn_file_actions_addclosefrom_np(&fa, 8) == 0, "addclosefrom");

    pid_t child = -1;
    char *cargv[] = {(char *)self, "actions", NULL};
    char *cenv[] = {NULL};
    int rc = posix_spawn(&child, self, &fa, NULL, cargv, cenv);
    check(posix_spawn_file_actions_destroy(&fa) == 0, "fa destroy");
    check(rc == 0 && child > 0, "actions posix_spawn");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait actions");
    close(8);
    close(9);

    // Parent cwd must still be work!
    char pcwd[256];
    check(getcwd(pcwd, sizeof pcwd) != NULL && strcmp(pcwd, work) == 0,
          "parent cwd unchanged after addchdir");
    int rf = open(out_file, O_RDONLY);
    check(rf >= 0, "open rel-out.txt");
    char outbuf[256] = {0};
    ssize_t n = read(rf, outbuf, sizeof outbuf - 1);
    check(n > 0, "read rel-out.txt");
    close(rf);
    say("%s", outbuf);
  }

  // 3. addfchdir_np.
  {
    int dirfd = open(sub2, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    check(dirfd >= 0, "open sub2 dirfd");
    posix_spawn_file_actions_t fa;
    check(posix_spawn_file_actions_init(&fa) == 0, "fa init fchdir");
    check(posix_spawn_file_actions_addfchdir_np(&fa, dirfd) == 0, "addfchdir");
    pid_t child = -1;
    char *cargv[] = {(char *)self, "fchdir", NULL};
    char *cenv[] = {NULL};
    int rc = posix_spawn(&child, self, &fa, NULL, cargv, cenv);
    check(posix_spawn_file_actions_destroy(&fa) == 0, "fa destroy fchdir");
    close(dirfd);
    check(rc == 0 && child > 0, "fchdir spawn");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait fchdir");
  }

  // 4. Self-dup clears FD_CLOEXEC and un-rescued CLOEXEC pipe is dropped.
  {
    int keep_pipe[2], drop_pipe[2];
    check(pipe2(keep_pipe, O_CLOEXEC) == 0, "pipe2 keep");
    check(pipe2(drop_pipe, O_CLOEXEC) == 0, "pipe2 drop");
    posix_spawn_file_actions_t fa;
    check(posix_spawn_file_actions_init(&fa) == 0, "fa selfdup");
    check(posix_spawn_file_actions_adddup2(&fa, keep_pipe[1], keep_pipe[1]) == 0,
          "adddup2 self");
    check(posix_spawn_file_actions_adddup2(&fa, keep_pipe[1], 11) == 0,
          "adddup2 target 11");
    char pfd_s[16], d11_s[16], drop_s[16];
    snprintf(pfd_s, sizeof pfd_s, "%d", keep_pipe[1]);
    snprintf(d11_s, sizeof d11_s, "%d", 11);
    snprintf(drop_s, sizeof drop_s, "%d", drop_pipe[1]);
    pid_t child = -1;
    char *cargv[] = {(char *)self, "selfdup", pfd_s, d11_s, drop_s, NULL};
    char *cenv[] = {NULL};
    int rc = posix_spawn(&child, self, &fa, NULL, cargv, cenv);
    check(posix_spawn_file_actions_destroy(&fa) == 0, "fa destroy selfdup");
    check(rc == 0 && child > 0, "selfdup spawn");
    close(keep_pipe[1]);
    close(drop_pipe[1]);
    char got[8] = {0};
    size_t total = 0;
    while (total < 2) {
      ssize_t r = read(keep_pipe[0], got + total, sizeof got - 1 - total);
      check(r > 0, "read keep_pipe");
      total += (size_t)r;
    }
    char drop_buf[4];
    check(read(drop_pipe[0], drop_buf, sizeof drop_buf) == 0, "drop_pipe EOF");
    close(keep_pipe[0]);
    close(drop_pipe[0]);
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait selfdup");
    say("selfdup: %s\n", got);
  }

  // 5. Late failing file action after addchdir_np restores parent cwd and preserves errno.
  {
    posix_spawn_file_actions_t fa;
    check(posix_spawn_file_actions_init(&fa) == 0, "fa fail init");
    check(posix_spawn_file_actions_addchdir_np(&fa, sub1) == 0, "fa fail chdir");
    check(posix_spawn_file_actions_addopen(&fa, 7, "/no-such-action-file",
                                           O_RDONLY, 0) == 0,
          "fa fail open");
    pid_t child = 99999;
    char *cargv[] = {(char *)self, "basic", NULL};
    char *cenv[] = {NULL};
    errno = EPIPE;
    int rc = posix_spawn(&child, self, &fa, NULL, cargv, cenv);
    int saved_errno = errno;
    check(posix_spawn_file_actions_destroy(&fa) == 0, "fa fail destroy");
    check(rc == ENOENT, "late failing action ENOENT");
#ifdef __wasi__
    check(saved_errno == EPIPE, "posix_spawn did not clobber errno");
#else
    (void)saved_errno;
#endif
    char pcwd[256];
    check(getcwd(pcwd, sizeof pcwd) != NULL && strcmp(pcwd, work) == 0,
          "parent cwd intact after failed action");
    say("late-action-fail: ENOENT\n");
  }

  // 6. Missing executable returns ENOENT synchronously and leaves errno untouched.
  {
    pid_t child = 77777;
    char *cargv[] = {"missing", NULL};
    char *cenv[] = {NULL};
    errno = EPIPE;
    int rc = posix_spawn(&child, "/no-such-waffle-binary", NULL, NULL, cargv, cenv);
    int saved_errno = errno;
    check(rc == ENOENT, "missing executable ENOENT");
#ifdef __wasi__
    check(saved_errno == EPIPE, "missing executable preserved errno");
#else
    (void)saved_errno;
#endif
    check(child == 77777, "missing executable did not overwrite pid");
    say("missing-exec: ENOENT\n");
  }

  // 7. SETSIGMASK + SETSIGDEF + SIG_IGN inheritance (HANDLE resets to DFL).
  {
    struct sigaction sa_ign, sa_hdl, old_int, old_usr1, old_term;
    memset(&sa_ign, 0, sizeof sa_ign);
    sa_ign.sa_handler = SIG_IGN;
    memset(&sa_hdl, 0, sizeof sa_hdl);
    sa_hdl.sa_handler = on_sig;
    check(sigaction(SIGINT, &sa_ign, &old_int) == 0, "parent SIGINT ignore");
    check(sigaction(SIGUSR1, &sa_ign, &old_usr1) == 0, "parent SIGUSR1 ignore");
    check(sigaction(SIGTERM, &sa_hdl, &old_term) == 0, "parent SIGTERM handle");
    sigset_t parent_block, old_mask;
    sigemptyset(&parent_block);
    sigaddset(&parent_block, SIGUSR2);
    check(sigprocmask(SIG_SETMASK, &parent_block, &old_mask) == 0,
          "parent block SIGUSR2");

    posix_spawnattr_t attr;
    check(posix_spawnattr_init(&attr) == 0, "attr init");
    sigset_t smask, sdef;
    sigemptyset(&smask);
    sigaddset(&smask, SIGHUP);
    sigemptyset(&sdef);
    sigaddset(&sdef, SIGUSR1);
    check(posix_spawnattr_setsigmask(&attr, &smask) == 0, "setsigmask");
    check(posix_spawnattr_setsigdefault(&attr, &sdef) == 0, "setsigdefault");
    check(posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK |
                                              POSIX_SPAWN_SETSIGDEF) == 0,
          "setflags");

    pid_t child = -1;
    char *cargv[] = {(char *)self, "signals", NULL};
    char *cenv[] = {NULL};
    int rc = posix_spawn(&child, self, NULL, &attr, cargv, cenv);
    check(posix_spawnattr_destroy(&attr) == 0, "attr destroy");
    check(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0, "restore mask");
    check(sigaction(SIGINT, &old_int, NULL) == 0, "restore SIGINT");
    check(sigaction(SIGUSR1, &old_usr1, NULL) == 0, "restore SIGUSR1");
    check(sigaction(SIGTERM, &old_term, NULL) == 0, "restore SIGTERM");
    check(rc == 0 && child > 0, "signals spawn");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait signals");
  }

  // 8. POSIX_SPAWN_SETPGROUP returns ENOSYS on Waffle S1c.
  {
#ifdef __wasi__
    posix_spawnattr_t attr;
    check(posix_spawnattr_init(&attr) == 0, "attr init pgrp");
    check(posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP) == 0,
          "setflags pgrp");
    pid_t child = 55555;
    char *cargv[] = {(char *)self, "basic", NULL};
    char *cenv[] = {NULL};
    int rc = posix_spawn(&child, self, NULL, &attr, cargv, cenv);
    check(posix_spawnattr_destroy(&attr) == 0, "attr destroy pgrp");
    check(rc == ENOSYS && child == 55555, "SETPGROUP returns ENOSYS");
#endif
    say("setpgroup: ok\n");
  }

  // 9. posix_spawnp PATH search (EACCES beats trailing ENOENT, then finds self).
  {
    char path_val[1024];
    snprintf(path_val, sizeof path_val, "%s/missing:%s:%s", work, noexec_dir,
             self_dir);
    check(setenv("PATH", path_val, 1) == 0, "setenv PATH");
    pid_t child = 88888;
    char *bad_argv[] = {"blocked_cmd", NULL};
    char *cenv[] = {NULL};
    int rc_acc = posix_spawnp(&child, "blocked_cmd", NULL, NULL, bad_argv, cenv);
    check(rc_acc == EACCES && child == 88888, "posix_spawnp EACCES");
    say("spawnp-eacces: EACCES\n");

    char *ok_argv[] = {self_base, "spawnp", "found", NULL};
    int rc_ok = posix_spawnp(&child, self_base, NULL, NULL, ok_argv, cenv);
    check(rc_ok == 0 && child > 0, "posix_spawnp found");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait spawnp");
  }

  // 10. execve / execle / execl / execv / execvp / execlp chain preserving PID, cwd, and CLOEXEC.
  {
    char path_val[1024];
    snprintf(path_val, sizeof path_val, "%s/missing:%s", work, self_dir);
    pid_t child = -1;
    char *cargv[] = {(char *)self, "exec-chain-1", (char *)self, self_base,
                     sub2, path_val, NULL};
    char *cenv[] = {NULL};
    int rc = posix_spawn(&child, self, NULL, NULL, cargv, cenv);
    check(rc == 0 && child > 0, "exec-chain spawn");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait exec-chain");
    say("exec-chain: done\n");
  }

  // Clean up scratch directory on native Linux and Waffle alike.
  unlink("extra8.txt");
  unlink("extra9.txt");
  unlink("exec-keep.txt");
  unlink("exec-drop.txt");
  unlink(out_file);
  unlink(noexec_cmd);
  check(chdir("/") == 0, "chdir /");
  rmdir(sub1);
  rmdir(sub2);
  rmdir(noexec_dir);
  rmdir(work);
  return 0;
}
