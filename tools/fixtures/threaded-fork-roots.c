// Forks from the main thread and from a pthread, the two patterns Git uses with pthreads: a
// filter started from an async callback, and a helper started while another thread reads. Each
// child uses only async-signal-safe calls before exec or _exit. The file is compiled for its
// optimized bytes; no test runs it.
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

// Nonzero TLS lands in the TLS template, zero TLS in its bss tail; both are per thread.
static _Thread_local int tls_depth = 7;
static _Thread_local char tls_scratch[48];
// Initialized data becomes a passive segment of the shared memory.
static char program[] = "/usr/bin/true";
static int forks_prepared;
static int registered = -1;

static void prepare(void) {
  forks_prepared++;
}

// A guest constructor the linker keeps: it registers with libc's fork handlers, so libc state
// is written before main.
__attribute__((constructor)) static void register_handlers(void) {
  registered = pthread_atfork(prepare, NULL, NULL);
}

static void exec_child(int out) {
  sigset_t empty;
  sigemptyset(&empty);
  sigprocmask(SIG_SETMASK, &empty, NULL);
  signal(SIGPIPE, SIG_DFL);
  if (out >= 0 && dup2(out, STDOUT_FILENO) < 0) _exit(126);
  if (out >= 0) close(out);
  char *argv[] = {program, NULL};
  execv(program, argv);
  _exit(127);
}

static int run_child(int out) {
  tls_depth++;
  snprintf(tls_scratch, sizeof(tls_scratch), "depth %d", tls_depth);
  fflush(NULL);
  pid_t pid = fork();
  if (pid == 0) exec_child(out);
  if (pid < 0) return -1;
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) return -1;
  return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

static void *thread_root(void *argument) {
  int *result = argument;
  *result = run_child(-1);
  return NULL;
}

int main(void) {
  if (registered != 0) return 2;
  int fds[2];
  if (pipe(fds) != 0) return 3;
  int from_thread = -1;
  pthread_t thread;
  if (pthread_create(&thread, NULL, thread_root, &from_thread) != 0) return 4;
  int from_main = run_child(fds[1]);
  close(fds[1]);
  pthread_join(thread, NULL);
  close(fds[0]);
  printf("%d %d %d %s\n", from_main, from_thread, forks_prepared, tls_scratch);
  return from_main == 0 && from_thread == 0 ? 0 : 1;
}
