#include <assert.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// Linker wrappers observe the real sysroot at the edges of its critical section.
// Pause after the host claim until the competing installer has entered sigaction.
enum { DEFAULT_MODE = 0, CRITICAL_ENTER = 6, ROUNDS = 256 };
enum phase { IDLE, ARMED, CLAIMED, INSTALLING, DONE };
static _Atomic enum phase phase;
static _Thread_local int writer;
static volatile sig_atomic_t a_count, b_count, resets;
static atomic_int ready, finished;

int __real___waffle_runtime_claim_signal(void *);
int __real___waffle_runtime_signal(int, int);

int __wrap___waffle_runtime_claim_signal(void *info) {
  int sig = __real___waffle_runtime_claim_signal(info);
  if (sig == SIGUSR1 && phase == ARMED) {
    phase = CLAIMED;
    while (phase == CLAIMED) sched_yield();
    assert(phase == INSTALLING);
  }
  return sig;
}

int __wrap___waffle_runtime_signal(int sig, int mode) {
  int rc = __real___waffle_runtime_signal(sig, mode);
  if (writer && mode == CRITICAL_ENTER && phase == CLAIMED) phase = INSTALLING;
  if (!writer && sig == SIGUSR1 && mode == DEFAULT_MODE && rc == 0) resets++;
  return rc;
}

static void check_mask(int self, int other) {
  sigset_t mask;
  assert(sigprocmask(SIG_BLOCK, NULL, &mask) == 0);
  assert(sigismember(&mask, SIGUSR1) == self);
  assert(sigismember(&mask, SIGUSR2) == other);
}

static void a(int sig) {
  check_mask(0, 1);
  a_count++;
  // The installer can finish while the handler runs, even on a one-shot delivery.
  if (phase == INSTALLING) while (phase != DONE) sched_yield();
}

static void b(int sig) {
  check_mask(1, 0);
  b_count++;
}

static void install_a(int flags) {
  struct sigaction action = {.sa_handler = a, .sa_flags = SA_NODEFER | flags};
  sigaddset(&action.sa_mask, SIGUSR2);
  assert(sigaction(SIGUSR1, &action, NULL) == 0);
}

static void *replace(void *next) {
  writer = 1;
  while (phase == ARMED) sched_yield();
  struct sigaction old;
  assert(sigaction(SIGUSR1, next, &old) == 0);
  phase = DONE;
  return old.sa_handler;
}

static void ordering(int reset) {
  install_a(reset ? SA_RESETHAND : 0);
  struct sigaction next = {.sa_handler = reset ? b : SIG_IGN, .sa_flags = SA_RESTART};
  pthread_t thread;
  phase = ARMED;
  assert(pthread_create(&thread, NULL, replace, &next) == 0);
  assert(raise(SIGUSR1) == 0);
  void *previous;
  assert(pthread_join(thread, &previous) == 0);
  assert(previous == (reset ? SIG_DFL : a));
  phase = IDLE;
  struct sigaction current;
  assert(sigaction(SIGUSR1, NULL, &current) == 0);
  assert(current.sa_handler == next.sa_handler && current.sa_flags == next.sa_flags);
  assert(raise(SIGUSR1) == 0);
}

// Reverse the order: install while pending, before the main thread can claim.
static void before_claim(int reset) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  assert(sigprocmask(SIG_BLOCK, &set, NULL) == 0);
  install_a(reset ? SA_RESETHAND : 0);
  assert(raise(SIGUSR1) == 0);
  struct sigaction next = {.sa_handler = reset ? b : SIG_IGN};
  pthread_t thread;
  assert(pthread_create(&thread, NULL, replace, &next) == 0);
  assert(pthread_join(thread, NULL) == 0);
  phase = IDLE;
  assert(sigprocmask(SIG_UNBLOCK, &set, NULL) == 0);
}

static void *reinstall(void *arg) {
  writer = 1;
  struct sigaction next = {.sa_handler = b, .sa_flags = SA_RESTART};
  for (int i = 1; i <= ROUNDS; ++i) {
    while (ready != i) sched_yield();
    assert(sigaction(SIGUSR1, &next, NULL) == 0);
    finished = i;
  }
  return NULL;
}

static void stress(void) {
  a_count = b_count = resets = 0;
  pthread_t thread;
  assert(pthread_create(&thread, NULL, reinstall, NULL) == 0);
  for (int i = 1; i <= ROUNDS; ++i) {
    install_a(SA_RESETHAND);
    ready = i;
    assert(raise(SIGUSR1) == 0);
    while (finished != i) sched_yield();
    struct sigaction current;
    assert(sigaction(SIGUSR1, NULL, &current) == 0);
    assert(current.sa_handler == b && current.sa_flags == SA_RESTART);
    assert(a_count + b_count == i && resets == a_count);
  }
  assert(pthread_join(thread, NULL) == 0);
}

static void announce(int sig) {
  assert(write(STDOUT_FILENO, "handled\n", 8) == 8);
}

static void *abort_thread(void *arg) { abort(); }

int main(int argc, char **argv) {
  if (argc == 1) {
    ordering(0);
    assert(a_count == 1 && b_count == 0 && resets == 0);
    ordering(1);
    assert(a_count == 2 && b_count == 1 && resets == 1);
    before_claim(0);
    assert(a_count == 2 && b_count == 1 && resets == 1);
    before_claim(1);
    assert(a_count == 2 && b_count == 2 && resets == 1);
    stress();
    return 0;
  }
  assert(signal(SIGABRT, announce) != SIG_ERR);
  if (!strcmp(argv[1], "main")) abort();
  pthread_t thread;
  assert(pthread_create(&thread, NULL, abort_thread, NULL) == 0);
  pthread_join(thread, NULL);
  return 1;
}
