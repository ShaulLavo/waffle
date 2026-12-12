#include <assert.h>
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <unistd.h>

#define IMPORT(name) __attribute__((import_module("runtime_proc"), import_name(#name)))
IMPORT(spawn) int spawn_member(const char *, int);
IMPORT(job_of) int job_of(int);
IMPORT(wait_job) int wait_job(int, int, int32_t *);
IMPORT(getpid) int execution_handle(void);
IMPORT(kill) int send_signal(int, int);

static void unexpected(int sig) { _exit(128 + sig); }

static int member(void) {
  struct sigaction attempt = {.sa_handler = unexpected}, old;
  assert(sigaction(SIGINT, &attempt, NULL) == -1 && errno == EINVAL);
  assert(signal(SIGINT, SIG_DFL) == SIG_ERR && errno == EINVAL);
  assert(sigaction(SIGINT, NULL, &old) == 0 && old.sa_handler == SIG_IGN);
  assert(sigaction(SIGUSR1, NULL, &old) == 0 && old.sa_handler == SIG_DFL);
  assert(raise(SIGTERM) == 0);
  assert(send_signal(execution_handle(), SIGTERM) == 0);
  return 0;
}

int main(int argc, char **argv) {
  if (argc > 1) return member();
  assert(signal(SIGINT, SIG_IGN) != SIG_ERR);
  assert(signal(SIGUSR1, unexpected) != SIG_ERR);
  const char request[] =
      "{\"executable\":\"/bin/signal-members\",\"argv\":[\"member\",\"check\"],"
      "\"cwd\":\"/\",\"processKind\":\"thread\",\"job\":-1,\"env\":{},"
      "\"fds\":[{\"parent\":2,\"child\":2}]}";
  int pid = spawn_member(request, sizeof request - 1);
  assert(pid > 0);
  int32_t result[2];
  assert(wait_job(job_of(pid), 0, result) == 0);
  assert(result[0] == 0 && result[1] == 0);
  assert(raise(SIGINT) == 0);
  return 0;
}
