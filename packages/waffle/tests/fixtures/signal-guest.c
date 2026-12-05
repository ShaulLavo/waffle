// POSIX signal mask, sigaction and abort cases for the shared libc. Each case is one run,
// selected by argv[1]; the harness checks stdout and how the process ended. The same source
// runs natively on Linux, where it states the semantics Waffle must match.
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifdef __wasi__
#include <stdint.h>
#define WAFFLE_IMPORT(name) \
  __attribute__((__import_module__("runtime_proc"), __import_name__(#name)))
WAFFLE_IMPORT(spawn) int waffle_spawn(const char *request, int length);
WAFFLE_IMPORT(exec) int waffle_exec(const char *request, int length);
WAFFLE_IMPORT(job_of) int waffle_job_of(int pid);
WAFFLE_IMPORT(wait_job) int waffle_wait_job(int job, int flags, int32_t *out);
#else
#include <spawn.h>
#include <sys/wait.h>
extern char **environ;
#endif

static volatile sig_atomic_t handled;

static void count(int sig) {
  (void)sig;
  handled++;
}

static void announce(int sig) {
  (void)sig;
  // A handler that returns: abort must still end the process with SIGABRT.
  if (write(1, "handler\n", 8) != 8) _exit(4);
}

static void line(const char *text) {
  fputs(text, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static int pending(int sig) {
  sigset_t set;
  if (sigpending(&set)) return -1;
  return sigismember(&set, sig);
}

static void mask(int how, int sig) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, sig);
  if (sigprocmask(how, &set, 0)) {
    line("sigprocmask failed");
    exit(3);
  }
}

static void handle(int sig, void (*handler)(int)) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = handler;
  sigemptyset(&action.sa_mask);
  if (sigaction(sig, &action, 0)) {
    line("sigaction failed");
    exit(3);
  }
}

// A blocked default SIGINT stays pending without ending the process; unblocking ends it.
static int blocked_default(void) {
  mask(SIG_BLOCK, SIGINT);
  raise(SIGINT);
  line("survived");
  printf("pending %d\n", pending(SIGINT));
  fflush(stdout);
  mask(SIG_UNBLOCK, SIGINT);
  line("unreachable");
  return 1;
}

// A handled signal raised while blocked runs before sigprocmask's unblock returns.
static int blocked_handler(void) {
  handle(SIGUSR1, count);
  mask(SIG_BLOCK, SIGUSR1);
  raise(SIGUSR1);
  printf("held %d pending %d\n", (int)handled, pending(SIGUSR1));
  mask(SIG_UNBLOCK, SIGUSR1);
  printf("delivered %d pending %d\n", (int)handled, pending(SIGUSR1));
  return 0;
}

// Changing the disposition of a blocked pending signal.
static int disposition_change(void) {
  // SIG_IGN discards it, even though it is blocked.
  mask(SIG_BLOCK, SIGTERM);
  raise(SIGTERM);
  printf("term pending %d\n", pending(SIGTERM));
  handle(SIGTERM, SIG_IGN);
  printf("term after ignore %d\n", pending(SIGTERM));
  handle(SIGTERM, SIG_DFL);
  mask(SIG_UNBLOCK, SIGTERM);
  // A handler replaced by a terminating default keeps it, and a handler again runs it.
  handle(SIGUSR2, count);
  mask(SIG_BLOCK, SIGUSR2);
  raise(SIGUSR2);
  handle(SIGUSR2, SIG_DFL);
  printf("usr2 after default %d\n", pending(SIGUSR2));
  handle(SIGUSR2, count);
  mask(SIG_UNBLOCK, SIGUSR2);
  printf("usr2 handled %d\n", (int)handled);
  // SIG_DFL for a signal whose default ignores it discards it.
  handle(SIGCHLD, count);
  mask(SIG_BLOCK, SIGCHLD);
  raise(SIGCHLD);
  printf("chld pending %d\n", pending(SIGCHLD));
  handle(SIGCHLD, SIG_DFL);
  printf("chld after default %d\n", pending(SIGCHLD));
  mask(SIG_UNBLOCK, SIGCHLD);
  printf("handled %d\n", (int)handled);
  return 0;
}

static int abort_with(const char *how) {
  if (!strcmp(how, "blocked")) mask(SIG_BLOCK, SIGABRT);
  if (!strcmp(how, "ignored")) handle(SIGABRT, SIG_IGN);
  if (!strcmp(how, "handler")) handle(SIGABRT, announce);
  abort();
}

// The child reports the mask it inherited, then raises SIGTERM, whose default ends it.
static int spawned_child(void) {
  sigset_t set;
  sigprocmask(SIG_BLOCK, 0, &set);
  printf("child usr2 %d term %d\n", sigismember(&set, SIGUSR2), sigismember(&set, SIGTERM));
  fflush(stdout);
  raise(SIGTERM);
  return 0;
}

// The replacement image reads the SIG_IGN it inherited, overrides it with a handler, restores
// what it read, and the signal is still ignored.
static int exec_ignore_child(void) {
  struct sigaction inherited, previous;
  if (sigaction(SIGTERM, 0, &inherited)) return 3;
  printf("inherited %s\n", inherited.sa_handler == SIG_IGN ? "ignore" : "other");
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = count;
  sigemptyset(&action.sa_mask);
  if (sigaction(SIGTERM, &action, &previous) || sigaction(SIGTERM, &previous, 0)) return 3;
  raise(SIGTERM);
  printf("still ignored %d\n", (int)handled);
  return 0;
}

#ifdef __wasi__
#define CHILD_FDS "\"fds\":[{\"child\":1,\"parent\":1},{\"child\":2,\"parent\":2}]"

// One child of this program with argv[1] "child". Returns how it ended: positive exit code or
// -signal.
static int spawn_child(const char *self) {
  char request[512];
  int length = snprintf(request, sizeof request,
                        "{\"executable\":\"%s\",\"argv\":[\"%s\",\"child\"],\"env\":{},"
                        "\"cwd\":\"/\",\"job\":-1," CHILD_FDS "}",
                        self, self);
  int pid = waffle_spawn(request, length);
  if (pid <= 0) return 1000 - pid;
  int32_t out[2];
  int job = waffle_job_of(pid), result;
  while ((result = waffle_wait_job(job, 0, out)) == -27) continue;
  if (result) return 2000 - result;
  return out[0] == 1 ? -out[1] : out[1];
}

static void exec_self(const char *self, const char *mode) {
  char request[512];
  int length = snprintf(request, sizeof request,
                        "{\"executable\":\"%s\",\"argv\":[\"%s\",\"%s\"],\"env\":{},"
                        "\"cwd\":\"/\"," CHILD_FDS "}",
                        self, self, mode);
  waffle_exec(request, length);
}
#else
static int spawn_child(const char *self) {
  (void)self;
  char *argv[] = {"signal-guest", "child", 0};
  pid_t pid;
  if (posix_spawn(&pid, "/proc/self/exe", 0, 0, argv, environ)) return 1000;
  int status;
  waitpid(pid, &status, 0);
  return WIFSIGNALED(status) ? -WTERMSIG(status) : WEXITSTATUS(status);
}

static void exec_self(const char *self, const char *mode) {
  (void)self;
  char *argv[] = {"signal-guest", (char *)mode, 0};
  execv("/proc/self/exe", argv);
}
#endif

// A spawned child inherits the parent's mask.
static int spawn_inherits_mask(const char *self) {
  mask(SIG_BLOCK, SIGUSR2);
  int ended = spawn_child(self);
  printf("child ended %d\n", ended);
  return 0;
}

// An ignored signal stays ignored across exec.
static int exec_keeps_ignore(const char *self) {
  handle(SIGTERM, SIG_IGN);
  exec_self(self, "exec-ignore-child");
  line("exec failed");
  return 1;
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  if (!strcmp(mode, "blocked-default")) return blocked_default();
  if (!strcmp(mode, "blocked-handler")) return blocked_handler();
  if (!strcmp(mode, "disposition-change")) return disposition_change();
  if (!strncmp(mode, "abort-", 6)) return abort_with(mode + 6);
  if (!strcmp(mode, "spawn")) return spawn_inherits_mask(argv[0]);
  if (!strcmp(mode, "child")) return spawned_child();
  if (!strcmp(mode, "exec-ignore")) return exec_keeps_ignore(argv[0]);
  if (!strcmp(mode, "exec-ignore-child")) return exec_ignore_child();
  fprintf(stderr, "unknown case %s\n", mode);
  return 2;
}
