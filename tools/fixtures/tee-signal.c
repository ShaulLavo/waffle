#include <assert.h>
#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

extern bool check_tee_signals(int, uintptr_t, uintptr_t, uintptr_t);
static volatile sig_atomic_t caught;
static void handle(int sig) { caught = sig; }

int main(void) {
  assert((uintptr_t)handle == 1);
  assert(signal(SIGPIPE, handle) == SIG_DFL);
  errno = 0;
  assert(check_tee_signals(SIGPIPE, (uintptr_t)SIG_IGN, (uintptr_t)SIG_ERR, (uintptr_t)handle));
  assert(errno == EINVAL);
  struct sigaction action;
  assert(sigaction(SIGPIPE, NULL, &action) == 0 && action.sa_handler == handle);
  assert(raise(SIGPIPE) == 0 && caught == SIGPIPE);
  assert(signal(SIGPIPE, SIG_DFL) == handle);
  return 0;
}
