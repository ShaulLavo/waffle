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

  if (strcmp(mode, "escape") == 0) {
    const char *expected = "q\"b\\t\tn\nc\x01\x1fu:caf\xc3\xa9";
    const char *v = getenv("ESC_VAL");
    check(argc > 2 && strcmp(argv[2], expected) == 0, "escape argv match");
    check(v != NULL && strcmp(v, expected) == 0, "escape env match");
    say("escape: ok\n");
    return 0;
  }

  if (strcmp(mode, "rel-run") == 0) {
    char cwd[256];
    check(getcwd(cwd, sizeof cwd) != NULL, "rel-run getcwd");
    const char *slash = strrchr(cwd, '/');
    const char *base = slash ? slash + 1 : cwd;
    say("rel-run: %s/%s\n", base, argc > 2 ? argv[2] : "");
    return 0;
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

  if (strcmp(mode, "addopen") == 0) {
    check(write(8, "A", 1) == 1, "retained writer");
    check(write(9, "B", 1) == 1, "reopened writer");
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

  if (strcmp(mode, "devnull") == 0) {
    // Stdout was redirected to /dev/null via addopen(1, "/dev/null", O_WRONLY, 0).
    const char *discarded = "MUST-NOT-APPEAR\n";
    check(write(1, discarded, strlen(discarded)) == (ssize_t)strlen(discarded),
          "write /dev/null stdout");
    return 0;
  }

  if (strcmp(mode, "unlinked-cwd") == 0) {
    const char *self = argv[2];
    const char *self_base = argv[3];
    const char *self_dir = argv[4];
    const char *ephemeral = argv[5];
    check(chdir(ephemeral) == 0, "chdir ephemeral");
    check(rmdir(ephemeral) == 0, "rmdir ephemeral");
    char *cenv[] = {NULL};
    pid_t child = 33333;
    char *rel_argv[] = {"./same_prog", NULL};
    int rc_rel = posix_spawn(&child, "./same_prog", NULL, NULL, rel_argv, cenv);
    check(rc_rel == ENOENT && child == 33333, "unlinked cwd rel posix_spawn ENOENT");
    check(setenv("PATH", ".", 1) == 0, "setenv PATH dot");
    char *bare_argv[] = {"same_prog", NULL};
    int rc_dot = posix_spawnp(&child, "same_prog", NULL, NULL, bare_argv, cenv);
    check(rc_dot == ENOENT && child == 33333, "unlinked cwd dot PATH ENOENT");
    char path_val[1024];
    snprintf(path_val, sizeof path_val, ".:%s", self_dir);
    check(setenv("PATH", path_val, 1) == 0, "setenv PATH dot+abs");
    char *abs_argv[] = {(char *)self_base, "spawnp", "unlinked-abs", NULL};
    int rc_abs = posix_spawnp(&child, self_base, NULL, NULL, abs_argv, cenv);
    check(rc_abs == 0 && child > 0, "unlinked cwd dot+abs posix_spawnp");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait unlinked dot+abs");
    char *abs_direct[] = {(char *)self, "spawnp", "unlinked-direct", NULL};
    check(posix_spawn(&child, self, NULL, NULL, abs_direct, cenv) == 0 &&
              child > 0,
          "unlinked cwd abs posix_spawn");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait unlinked direct");
    errno = 0;
    check(execve("./same_prog", rel_argv, cenv) == -1 && errno == ENOENT,
          "unlinked cwd rel execve ENOENT");
    char *exec_argv[] = {(char *)self_base, "unlinked-exec-done", NULL};
    execvp(self_base, exec_argv);
    check(0, "unlinked cwd execvp failed");
  }

  if (strcmp(mode, "unlinked-exec-done") == 0) {
    say("unlinked-cwd: ok\n");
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
#ifdef __wasi__
    check_image_growth();
#endif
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
#ifdef __wasi__
    check_image_growth();
#endif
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

static void write_nonexec(const char *path) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  check(fd >= 0, "open nonexec");
  check(close(fd) == 0, "close nonexec");
  check(chmod(path, 0644) == 0, "chmod nonexec");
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

// addopen closes 9 before resolving its path. Only the distinct alias at 8 survives.
static void open_pipe_alias(const char *self, int writer, int duplicate,
                            int close_first, const char *path, int expected) {
  posix_spawn_file_actions_t fa;
  check(posix_spawn_file_actions_init(&fa) == 0, "pipe actions");
  check(posix_spawn_file_actions_adddup2(&fa, writer, 9) == 0, "pipe target");
  if (duplicate)
    check(posix_spawn_file_actions_adddup2(&fa, 9, 8) == 0, "pipe duplicate");
  if (close_first)
    check(posix_spawn_file_actions_addclose(&fa, 9) == 0, "explicit close");
  check(posix_spawn_file_actions_addopen(&fa, 9, path, O_WRONLY, 0) == 0,
        "pipe alias");
  char *args[] = {(char *)self, "addopen", NULL};
  char *env[] = {NULL};
  pid_t child = -1;
  int rc = posix_spawn(&child, self, &fa, NULL, args, env);
  check(posix_spawn_file_actions_destroy(&fa) == 0, "destroy pipe actions");
  check(rc == expected, "addopen pipe result");
  if (rc) return;
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
            WEXITSTATUS(status) == 0,
        "wait pipe alias");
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

  // 1b. Round-trip quotes, backslashes, control bytes, and UTF-8 in argv and env.
  {
    pid_t child = -1;
    char *cargv[] = {(char *)self, "escape",
                     "q\"b\\t\tn\nc\x01\x1fu:caf\xc3\xa9", NULL};
    char *cenv[] = {"ESC_VAL=q\"b\\t\tn\nc\x01\x1fu:caf\xc3\xa9", NULL};
    int rc = posix_spawn(&child, self, NULL, NULL, cargv, cenv);
    check(rc == 0 && child > 0, "escape posix_spawn");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait escape");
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

  {
    int ends[2];
    check(pipe2(ends, O_CLOEXEC) == 0, "pipe for addopen");
    open_pipe_alias(self, ends[1], 0, 0, "/dev/fd/9", ENOENT);
    open_pipe_alias(self, ends[1], 1, 0, "/dev/fd/9", ENOENT);
    open_pipe_alias(self, ends[1], 1, 1, "/dev/fd/9", ENOENT);
    open_pipe_alias(self, ends[1], 1, 0, "/dev/fd/8", 0);
    close(ends[1]);
    char byte;
    check(read(ends[0], &byte, 1) == 1 && byte == 'A', "read duplicate");
    check(read(ends[0], &byte, 1) == 1 && byte == 'B', "read replacement");
    check(read(ends[0], &byte, 1) == 0, "addopen writer cleanup");
    close(ends[0]);
    say("addopen: target ENOENT, duplicate AB, EOF\n");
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

    // Trailing slash in PATH entry.
    snprintf(path_val, sizeof path_val, "%s/:%s/missing", self_dir, work);
    check(setenv("PATH", path_val, 1) == 0, "setenv PATH trailing slash");
    char *ts_argv[] = {self_base, "spawnp", "trailing-slash", NULL};
    int rc_ts = posix_spawnp(&child, self_base, NULL, NULL, ts_argv, cenv);
    check(rc_ts == 0 && child > 0, "posix_spawnp trailing slash");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait spawnp trailing slash");

    // All-absolute PATH + missing bare name: failing file action (EBADF) must run before
    // missing-executable admission (ENOENT), while valid file action still returns ENOENT.
    check(setenv("PATH", "/bin:/usr/bin", 1) == 0, "setenv abs PATH");
    char *miss_argv[] = {"no_such_waffle_bare_cmd", NULL};
    posix_spawn_file_actions_t fa_bad, fa_ok;
    check(posix_spawn_file_actions_init(&fa_bad) == 0, "fa abs bad");
    check(posix_spawn_file_actions_adddup2(&fa_bad, 99, 7) == 0, "adddup2 99->7");
    child = 77777;
    int rc_bad_fa = posix_spawnp(&child, "no_such_waffle_bare_cmd", &fa_bad, NULL,
                                 miss_argv, cenv);
    check(posix_spawn_file_actions_destroy(&fa_bad) == 0, "destroy fa_bad");
    check(rc_bad_fa == EBADF && child == 77777,
          "abs PATH missing bare + bad dup2 -> EBADF");

    check(posix_spawn_file_actions_init(&fa_ok) == 0, "fa abs ok");
    check(posix_spawn_file_actions_adddup2(&fa_ok, 1, 7) == 0, "adddup2 1->7");
    child = 77778;
    int rc_ok_fa = posix_spawnp(&child, "no_such_waffle_bare_cmd", &fa_ok, NULL,
                                miss_argv, cenv);
    check(posix_spawn_file_actions_destroy(&fa_ok) == 0, "destroy fa_ok");
    check(rc_ok_fa == ENOENT && child == 77778,
          "abs PATH missing bare + ok dup2 -> ENOENT");
    say("spawnp-fa-order: EBADF,ENOENT\n");

    // Ordered addopen to /dev/null redirects stdout without requiring a physical /dev/null.
    posix_spawn_file_actions_t fa_null;
    check(posix_spawn_file_actions_init(&fa_null) == 0, "fa devnull");
    check(posix_spawn_file_actions_addopen(&fa_null, 1, "/dev/null", O_WRONLY,
                                           0) == 0,
          "addopen /dev/null");
    char *null_argv[] = {(char *)self, "devnull", NULL};
    child = -1;
    check(posix_spawn(&child, self, &fa_null, NULL, null_argv, cenv) == 0 &&
              child > 0,
          "posix_spawn /dev/null");
    check(posix_spawn_file_actions_destroy(&fa_null) == 0, "destroy fa_null");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait /dev/null");
    say("devnull-stdout: ok\n");
  }

  // 9b. Relative executable lookup & PATH search after addchdir_np / addfchdir_np,
  //     with distinct entries sharing the same relative name in parent vs child cwd
  //     (parent has non-executable traps for same_prog and relbin/tool and an executable
  //     symlink for relnoexec/blocked_rel; child cwd has the opposite).
  char p_prog[192], s1_prog[192], s2_prog[192];
  char p_relbin[192], p_tool[224], s1_relbin[192], s1_tool[224];
  char p_noexec[192], p_blocked[224], s1_noexec[192], s1_blocked[224];
  snprintf(p_prog, sizeof p_prog, "%s/same_prog", work);
  snprintf(s1_prog, sizeof s1_prog, "%s/same_prog", sub1);
  snprintf(s2_prog, sizeof s2_prog, "%s/same_prog", sub2);
  snprintf(p_relbin, sizeof p_relbin, "%s/relbin", work);
  snprintf(p_tool, sizeof p_tool, "%s/tool", p_relbin);
  snprintf(s1_relbin, sizeof s1_relbin, "%s/relbin", sub1);
  snprintf(s1_tool, sizeof s1_tool, "%s/tool", s1_relbin);
  snprintf(p_noexec, sizeof p_noexec, "%s/relnoexec", work);
  snprintf(p_blocked, sizeof p_blocked, "%s/blocked_rel", p_noexec);
  snprintf(s1_noexec, sizeof s1_noexec, "%s/relnoexec", sub1);
  snprintf(s1_blocked, sizeof s1_blocked, "%s/blocked_rel", s1_noexec);
  check(mkdir(p_relbin, 0755) == 0, "mkdir p_relbin");
  check(mkdir(s1_relbin, 0755) == 0, "mkdir s1_relbin");
  check(mkdir(p_noexec, 0755) == 0, "mkdir p_noexec");
  check(mkdir(s1_noexec, 0755) == 0, "mkdir s1_noexec");
  write_nonexec(p_prog);
  write_nonexec(p_tool);
  write_nonexec(s1_blocked);
  check(symlink(self, s1_prog) == 0, "symlink s1_prog");
  check(symlink(self, s2_prog) == 0, "symlink s2_prog");
  check(symlink(self, s1_tool) == 0, "symlink s1_tool");
  check(symlink(self, p_blocked) == 0, "symlink p_blocked");
  {
    char *cenv[] = {NULL};
    char *rargv1[] = {"./same_prog", "rel-run", "chdir", NULL};
    char *rargv2[] = {"./same_prog", "rel-run", "spawnp-slash", NULL};
    char *bare_argv1[] = {"same_prog", "rel-run", "empty-path", NULL};
    char *tool_argv[] = {"tool", "rel-run", "relbin", NULL};
    char *fargv1[] = {"./same_prog", "rel-run", "fchdir", NULL};
    char *fargv2[] = {"same_prog", "rel-run", "lead-empty", NULL};
    int status = 0;

    // Relative posix_spawn after addchdir_np selects sub1/same_prog (parent's is 0644).
    posix_spawn_file_actions_t fa1;
    check(posix_spawn_file_actions_init(&fa1) == 0, "fa rel chdir");
    check(posix_spawn_file_actions_addchdir_np(&fa1, sub1) == 0, "addchdir rel");
    pid_t child = -1;
    check(posix_spawn(&child, "./same_prog", &fa1, NULL, rargv1, cenv) == 0,
          "rel posix_spawn chdir");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait rel chdir");

    // Relative slash-containing posix_spawnp after addchdir_np selects sub1/same_prog.
    child = -1;
    check(posix_spawnp(&child, "./same_prog", &fa1, NULL, rargv2, cenv) == 0,
          "rel posix_spawnp slash chdir");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait rel spawnp slash");

    // Bare posix_spawnp with empty PATH ("") after addchdir_np selects sub1/same_prog.
    check(setenv("PATH", "", 1) == 0, "setenv empty PATH");
    child = -1;
    check(posix_spawnp(&child, "same_prog", &fa1, NULL, bare_argv1, cenv) == 0,
          "rel posix_spawnp empty PATH");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait rel spawnp empty PATH");

    // Bare posix_spawnp with relative PATH ("relbin") after addchdir_np selects sub1/relbin/tool.
    check(setenv("PATH", "relbin", 1) == 0, "setenv relbin PATH");
    child = -1;
    check(posix_spawnp(&child, "tool", &fa1, NULL, tool_argv, cenv) == 0,
          "rel posix_spawnp relbin");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait rel spawnp relbin");

    // Bare posix_spawnp with relative PATH preserves EACCES over trailing ENOENT
    // (parent's relnoexec/blocked_rel is executable, child's is 0644).
    check(setenv("PATH", "relnoexec:missing", 1) == 0, "setenv relnoexec PATH");
    char *blk_argv[] = {"blocked_rel", "rel-run", "blocked", NULL};
    child = 66666;
    int rc_blk = posix_spawnp(&child, "blocked_rel", &fa1, NULL, blk_argv, cenv);
    check(rc_blk == EACCES && child == 66666, "rel posix_spawnp EACCES");
    say("rel-spawnp-eacces: EACCES\n");
    check(posix_spawn_file_actions_destroy(&fa1) == 0, "destroy fa1");

    // Relative posix_spawn & empty-entry PATH posix_spawnp after addfchdir_np select sub2/same_prog.
    int sub2_fd = open(sub2, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    check(sub2_fd >= 0, "open sub2 for rel fchdir");
    posix_spawn_file_actions_t fa2;
    check(posix_spawn_file_actions_init(&fa2) == 0, "fa rel fchdir");
    check(posix_spawn_file_actions_addfchdir_np(&fa2, sub2_fd) == 0,
          "addfchdir rel");
    child = -1;
    check(posix_spawn(&child, "./same_prog", &fa2, NULL, fargv1, cenv) == 0,
          "rel posix_spawn fchdir");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait rel fchdir");

    check(setenv("PATH", ":/nonexistent", 1) == 0, "setenv leading-empty PATH");
    child = -1;
    check(posix_spawnp(&child, "same_prog", &fa2, NULL, fargv2, cenv) == 0,
          "rel posix_spawnp leading-empty fchdir");
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait rel spawnp leading-empty fchdir");
    check(posix_spawn_file_actions_destroy(&fa2) == 0, "destroy fa2");
    close(sub2_fd);
  }

  // 9c. Empty pathname in open/chdir file actions fails with ENOENT at action execution time.
  {
    char *cargv[] = {(char *)self, "basic", NULL};
    char *cenv[] = {NULL};
    pid_t child = 44444;

    posix_spawn_file_actions_t fa_open;
    check(posix_spawn_file_actions_init(&fa_open) == 0, "fa empty open");
    check(posix_spawn_file_actions_addopen(&fa_open, 7, "", O_RDONLY, 0) == 0,
          "addopen empty");
    int rc_open = posix_spawn(&child, self, &fa_open, NULL, cargv, cenv);
    check(posix_spawn_file_actions_destroy(&fa_open) == 0, "destroy fa_open");
    check(rc_open == ENOENT && child == 44444, "empty open path -> ENOENT");

    posix_spawn_file_actions_t fa_chdir;
    check(posix_spawn_file_actions_init(&fa_chdir) == 0, "fa empty chdir");
    check(posix_spawn_file_actions_addchdir_np(&fa_chdir, "") == 0,
          "addchdir empty");
    int rc_chdir = posix_spawn(&child, self, &fa_chdir, NULL, cargv, cenv);
    check(posix_spawn_file_actions_destroy(&fa_chdir) == 0, "destroy fa_chdir");
    check(rc_chdir == ENOENT && child == 44444, "empty chdir path -> ENOENT");

    posix_spawn_file_actions_t fa_order;
    check(posix_spawn_file_actions_init(&fa_order) == 0, "fa empty order");
    check(posix_spawn_file_actions_adddup2(&fa_order, 99, 7) == 0,
          "adddup2 99->7");
    check(posix_spawn_file_actions_addopen(&fa_order, 7, "", O_RDONLY, 0) == 0,
          "addopen empty after bad dup2");
    int rc_order = posix_spawn(&child, self, &fa_order, NULL, cargv, cenv);
    check(posix_spawn_file_actions_destroy(&fa_order) == 0, "destroy fa_order");
    check(rc_order == EBADF && child == 44444, "bad dup2 beats late empty open");
    say("empty-path: ENOENT,ENOENT,EBADF\n");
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

  // 11. Unlinked cwd: relative spawn/exec/PATH fail ENOENT while absolute entries still succeed.
  {
    char ephemeral[192];
    snprintf(ephemeral, sizeof ephemeral, "%s/ephemeral", work);
    check(mkdir(ephemeral, 0755) == 0, "mkdir ephemeral");
    pid_t child = -1;
    char *cargv[] = {(char *)self, "unlinked-cwd", (char *)self, self_base,
                     self_dir, ephemeral, NULL};
    char *cenv[] = {NULL};
    check(posix_spawn(&child, self, NULL, NULL, cargv, cenv) == 0 && child > 0,
          "spawn unlinked-cwd");
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "wait unlinked-cwd");
  }

  // Clean up scratch directory on native Linux and Waffle alike.
  unlink("extra8.txt");
  unlink("extra9.txt");
  unlink("exec-keep.txt");
  unlink("exec-drop.txt");
  unlink(out_file);
  unlink(noexec_cmd);
  unlink(p_prog);
  unlink(s1_prog);
  unlink(s2_prog);
  unlink(p_tool);
  unlink(s1_tool);
  unlink(s1_blocked);
  check(chdir("/") == 0, "chdir /");
  rmdir(p_relbin);
  rmdir(s1_relbin);
  rmdir(s1_noexec);
  rmdir(sub1);
  rmdir(sub2);
  rmdir(noexec_dir);
  rmdir(work);
  return 0;
}
