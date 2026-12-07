// Deterministic startup-observation fixture for Waffle's posix_spawn / posix_spawnp.
// Driven by test-wasi-libc.ts both against a scripted runtime_proc harness (verifying
// exact -EAGAIN / -EINTR / -ECANCELED / positive START_FAILED / access_cancel loops)
// and against a real Waffle runtime with barrier-pinned program loaders.
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"

static volatile sig_atomic_t handled_count = 0;
static volatile sig_atomic_t write_ack = 0;

static void on_usr1(int sig) {
  (void)sig;
  handled_count++;
  if (write_ack) {
    char c = 'H';
    (void)write(1, &c, 1);
  }
}

static void install_usr1_handler(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_usr1;
  check(sigaction(SIGUSR1, &sa, NULL) == 0, "sigaction SIGUSR1");
}

int main(int argc, char **argv) {
  check(argc >= 2, "mode required");
  const char *mode = argv[1];
  char *cenv[] = {NULL};

  if (strcmp(mode, "start-fail-eintr") == 0) {
    install_usr1_handler();
    pid_t child = 77777;
    char *cargv[] = {"/bin/fail", NULL};
    errno = EPIPE;
    int rc = posix_spawn(&child, "/bin/fail", NULL, NULL, cargv, cenv);
    int saved_errno = errno;
    check(rc == ENOEXEC, "start-fail-eintr rc == ENOEXEC");
    check(saved_errno == EPIPE, "start-fail-eintr preserved errno");
    check(child == 77777, "start-fail-eintr untouched pid");
    int st = 0;
    errno = 0;
    check(waitpid(50, &st, 0) == -1 && errno == ECHILD,
          "start-fail-eintr fully reaped");
    say("start-fail-eintr: rc=%d handled=%d\n", rc, (int)handled_count);
    return 0;
  }

  if (strcmp(mode, "canceled-before-start") == 0) {
    pid_t child = -1;
    char *cargv[] = {"/bin/killed", NULL};
    int rc = posix_spawn(&child, "/bin/killed", NULL, NULL, cargv, cenv);
    check(rc == 0 && child == 51, "canceled-before-start rc=0 pid=51");
    int st = 0;
    check(waitpid(child, &st, 0) == 51, "canceled-before-start waitpid");
    check(WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL,
          "canceled-before-start SIGKILL status");
    say("canceled-before-start: pid=%ld sig=%d\n", (long)child, WTERMSIG(st));
    return 0;
  }

  if (strcmp(mode, "path-access") == 0) {
    install_usr1_handler();
    check(setenv("PATH", "/p1", 1) == 0, "setenv PATH");
    pid_t child = -1;
    char *ok_argv[] = {"eintr_ok", NULL};
    int rc1 = posix_spawnp(&child, "eintr_ok", NULL, NULL, ok_argv, cenv);
    check(rc1 == 0 && child == 52, "path-access eintr_ok succeeded");
    check(handled_count == 1, "path-access handled signal during poll");

    pid_t child2 = 88888;
    char *abort_argv[] = {"poll_abort", NULL};
    int rc2 = posix_spawnp(&child2, "poll_abort", NULL, NULL, abort_argv, cenv);
    check(rc2 == EIO && child2 == 88888, "path-access poll_abort EIO");
    say("path-access: ok=%d abort=%d handled=%d\n", rc1, rc2, (int)handled_count);
    return 0;
  }

  if (strcmp(mode, "barrier-start-fail") == 0) {
    write_ack = 1;
    install_usr1_handler();
    pid_t child = 66666;
    char *cargv[] = {"/bin/barrier-fail", NULL};
    errno = EPIPE;
    int rc = posix_spawn(&child, "/bin/barrier-fail", NULL, NULL, cargv, cenv);
    int saved_errno = errno;
    check(rc == ENOEXEC, "barrier-start-fail ENOEXEC");
    check(saved_errno == EPIPE, "barrier-start-fail preserved errno");
    check(child == 66666, "barrier-start-fail pid untouched");
    int st = 0;
    errno = 0;
    check(waitpid(-1, &st, WNOHANG) == -1 && errno == ECHILD,
          "barrier-start-fail no unreaped child");
    say("barrier-start-fail: rc=%d handled=%d\n", rc, (int)handled_count);
    return 0;
  }

  if (strcmp(mode, "barrier-killed") == 0) {
    pid_t child = -1;
    char *cargv[] = {"/bin/barrier-killed", NULL};
    int rc = posix_spawn(&child, "/bin/barrier-killed", NULL, NULL, cargv, cenv);
    check(rc == 0 && child > 0, "barrier-killed rc=0");
    int st = 0;
    check(waitpid(child, &st, 0) == child, "barrier-killed waitpid");
    check(WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL,
          "barrier-killed WIFSIGNALED SIGKILL");
    say("barrier-killed: sig=%d\n", WTERMSIG(st));
    return 0;
  }

  check(0, "unknown mode");
  return 1;
}
