// Per-thread signal masks across nested pthread creation, compared with Linux.
//
// The scenario runs twice: once with the main thread's mask empty and once with SIGPIPE alone
// blocked, the two application masks Git's run-command carries. Every line is the calling
// thread's own mask as pthread_sigmask reports it. No signal is sent
// to a thread whose mask differs from the main thread's, so delivery never depends on which
// thread Linux would pick.
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const struct {
  int signal;
  const char *name;
} watched[] = {
    {SIGINT, "INT"},   {SIGKILL, "KILL"}, {SIGUSR1, "USR1"}, {SIGUSR2, "USR2"},
    {SIGPIPE, "PIPE"}, {SIGTERM, "TERM"}, {SIGCHLD, "CHLD"}, {SIGSTOP, "STOP"},
};

enum step { START, T1_BLOCKED, MAIN_BLOCKED, T1_DONE };
static atomic_int step;
static const char *self_path;
static const char *mode;

static void await_step(int wanted) {
  while (atomic_load(&step) != wanted) sched_yield();
}

static void fail(const char *what, int code) {
  printf("FAIL %s: %d\n", what, code);
  fflush(stdout);
  exit(1);
}

static void check(const char *what, int code) {
  if (code != 0) fail(what, code);
}

static sigset_t of(int first, int second) {
  sigset_t set;
  sigemptyset(&set);
  if (first) sigaddset(&set, first);
  if (second) sigaddset(&set, second);
  return set;
}

static void format(char *out, size_t size, const sigset_t *mask) {
  out[0] = 0;
  for (size_t i = 0; i < sizeof watched / sizeof watched[0]; i++) {
    if (!sigismember(mask, watched[i].signal)) continue;
    if (out[0]) strncat(out, " ", size - strlen(out) - 1);
    strncat(out, watched[i].name, size - strlen(out) - 1);
  }
  if (!out[0]) strncpy(out, "-", size);
}

/** Print the calling thread's mask, read with a null set (so `how` is ignored). */
static void show(const char *who) {
  sigset_t mask;
  check("query", pthread_sigmask(SIG_BLOCK, NULL, &mask));
  char text[96];
  format(text, sizeof text, &mask);
  printf("%s %s: %s\n", mode, who, text);
  fflush(stdout);
}

static void change(const char *what, int how, int first, int second) {
  sigset_t set = of(first, second);
  check(what, pthread_sigmask(how, &set, NULL));
}

/** posix_spawn this program as `child`; it prints the mask it started with. */
static void spawn_child(const char *who) {
  char *argv[] = {(char *)self_path, "child", (char *)mode, (char *)who, NULL};
  pid_t pid;
  check("posix_spawn", posix_spawn(&pid, self_path, NULL, NULL, argv, environ));
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) fail("waitpid", errno);
  if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) fail("child status", status);
}

static void *nested(void *arg) {
  // Created by t1, not by main: it starts with t1's mask.
  show("t2 start");
  change("t2 set empty", SIG_SETMASK, 0, 0);
  show("t2 set empty");
  // SIGKILL and SIGSTOP are silently left out.
  change("t2 block", SIG_BLOCK, SIGKILL, SIGTERM);
  change("t2 block", SIG_BLOCK, SIGSTOP, 0);
  show("t2 block KILL STOP TERM");
  change("t2 unblock", SIG_UNBLOCK, SIGTERM, 0);
  show("t2 unblock TERM");
  // Git's start_command: block everything, keep the old mask, restore it.
  sigset_t all, old;
  sigfillset(&all);
  check("t2 fill", pthread_sigmask(SIG_SETMASK, &all, &old));
  show("t2 fill");
  check("t2 restore", pthread_sigmask(SIG_SETMASK, &old, NULL));
  show("t2 restore");
  // An unknown `how` with a set is EINVAL and changes nothing; with a null set it only reads.
  int invalid = pthread_sigmask(SIG_BLOCK + SIG_UNBLOCK + SIG_SETMASK + 7, &all, NULL);
  printf("%s t2 invalid how: %s\n", mode, invalid == EINVAL ? "EINVAL" : "unexpected");
  sigset_t read;
  check("t2 invalid query", pthread_sigmask(SIG_BLOCK + SIG_UNBLOCK + SIG_SETMASK + 7, NULL, &read));
  show("t2 after invalid");
  // A child spawned by this thread starts with this thread's mask.
  change("t2 set TERM", SIG_SETMASK, SIGTERM, 0);
  spawn_child("t2 child");
  return arg;
}

static void *first(void *arg) {
  // Created by main: it starts with main's mask, not with any mask libc blocks internally.
  show("t1 start");
  change("t1 block USR1", SIG_BLOCK, SIGUSR1, 0);
  show("t1 block USR1");
  atomic_store(&step, T1_BLOCKED);
  await_step(MAIN_BLOCKED);
  // Main blocked SIGUSR2 after creating this thread: this mask is unchanged.
  show("t1 after main");
  pthread_t thread;
  check("t1 create", pthread_create(&thread, NULL, nested, NULL));
  check("t1 join", pthread_join(thread, NULL));
  // Nothing t2 did reached its creator.
  show("t1 after t2");
  atomic_store(&step, T1_DONE);
  return arg;
}

static void *third(void *arg) {
  show("t3 start");
  return arg;
}

static void *from_handler(void *arg) {
  show("t4 start");
  return arg;
}

/** A thread created inside a handler starts with the mask the handler runs under. */
static void handler(int signal) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, from_handler, NULL) != 0) _exit(3);
  if (pthread_join(thread, NULL) != 0) _exit(4);
}

/** One run of the scenario with the main thread's mask set to `base` alone. */
static void scenario(const char *name, int base) {
  mode = name;
  atomic_store(&step, START);
  change("main set", SIG_SETMASK, base, 0);
  show("main start");

  pthread_t thread;
  check("main create t1", pthread_create(&thread, NULL, first, NULL));
  await_step(T1_BLOCKED);
  // t1 blocked SIGUSR1: this thread's mask is unchanged.
  show("main after t1");
  change("main block USR2", SIG_BLOCK, SIGUSR2, 0);
  show("main block USR2");
  atomic_store(&step, MAIN_BLOCKED);
  await_step(T1_DONE);
  check("main join t1", pthread_join(thread, NULL));
  show("main after t1 exit");

  // A thread created now takes main's current mask.
  check("main create t3", pthread_create(&thread, NULL, third, NULL));
  check("main join t3", pthread_join(thread, NULL));

  // A child spawned by main starts with main's mask.
  spawn_child("main child");

  // The handler runs with SIGUSR2 and its sa_mask (SIGTERM) added.
  struct sigaction action = {.sa_handler = handler};
  sigemptyset(&action.sa_mask);
  sigaddset(&action.sa_mask, SIGTERM);
  check("sigaction", sigaction(SIGUSR2, &action, NULL));
  change("main unblock USR2", SIG_UNBLOCK, SIGUSR2, 0);
  if (raise(SIGUSR2) != 0) fail("raise", errno);
  show("main end");
}

int main(int argc, char **argv) {
  self_path = argv[0];
  if (argc == 4 && !strcmp(argv[1], "child")) {
    mode = argv[2];
    show(argv[3]);
    return 0;
  }
  if (argc != 1) fail("usage", argc);
  scenario("empty", 0);
  scenario("sigpipe", SIGPIPE);
  return 0;
}
