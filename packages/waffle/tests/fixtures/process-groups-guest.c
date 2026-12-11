// Process groups and sessions through the patched libc (docs/processes.md, "Process groups").
// Built by tooling/test-wasi-libc.ts with -D_GNU_SOURCE, waffle-process.o and the shared
// command-cwd startup (for `mkfifo`), and run by
// tests/process-groups-libc.test.ts as a host launch. Spawning has no libc wrapper yet, so
// children come from runtime_proc.spawn directly.
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define IMPORT(name) __attribute__((import_module("runtime_proc"), import_name(name)))
IMPORT("spawn") extern int32_t process_spawn(const char *request, uint32_t length);
IMPORT("job_of") extern int32_t process_job_of(int32_t pid);
IMPORT("wait_job") extern int32_t process_wait_job(int32_t job, int32_t flags, uint32_t *status);

// The pid every FIFO pipe's ends are held under in its root's pipe registry. The build passes
// `KERNEL_FIFO_HOLDER_PID` (proc/identity.ts) in as `-DFIFO_HOLDER`. No process has it.
#ifndef FIFO_HOLDER
#error "build with -DFIFO_HOLDER=<KERNEL_FIFO_HOLDER_PID>"
#endif
#define HOLDER_FIFO "/process-groups.fifo"

static int failures;
static volatile sig_atomic_t usr1_count;

static void on_usr1(int sig) {
  (void)sig;
  usr1_count++;
}

#define CHECK(condition)                                                                   \
  do {                                                                                     \
    if (!(condition)) {                                                                    \
      printf("FAIL line %d: %s (errno %d)\n", __LINE__, #condition, errno);                 \
      failures++;                                                                          \
    }                                                                                      \
    errno = 0;                                                                             \
  } while (0)

static void spin(void) {
  volatile uint32_t ticks = 0;
  for (;;) ticks++;
}

static int32_t spawn_spinner(const char *self) {
  char request[512];
  int length = snprintf(request, sizeof request,
                        "{\"executable\":\"%s\",\"argv\":[\"%s\",\"spin\"],\"env\":{},"
                        "\"cwd\":\"/\",\"job\":-1,\"fds\":[]}",
                        self, self);
  if (length < 0 || (size_t)length >= sizeof request) return -1;
  return process_spawn(request, (uint32_t)length);
}

static uint32_t wait_status(int32_t pid, uint32_t *code) {
  uint32_t status[2] = {0, 0};
  int32_t job = process_job_of(pid);
  int32_t result;
  do result = process_wait_job(job, 0, status);
  while (result == -EINTR);
  *code = status[1];
  return result == 0 ? status[0] : UINT32_MAX;
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "spin") == 0) spin();

  // A host launch joins its runtime root's session and group.
  pid_t group = getpgrp();
  CHECK(group > 0);
  CHECK(getpgid(0) == group);
  CHECK(getsid(0) == group);

  pid_t self = setsid();
  CHECK(self > 0 && self != group);
  CHECK(getpgrp() == self);
  CHECK(getsid(0) == self);
  CHECK(setsid() == -1 && errno == EPERM);
  CHECK(setpgid(0, 0) == -1 && errno == EPERM);
  CHECK(getpgid(999999) == -1 && errno == ESRCH);
  CHECK(getpgid(-1) == -1 && errno == EINVAL);
  CHECK(getsid(-1) == -1 && errno == ESRCH);

  // Signal-zero probes of the caller's own group and boundary pids.
  CHECK(kill(0, 0) == 0);
  CHECK(killpg(0, 0) == 0);
  CHECK(kill(-self, 0) == 0);
  CHECK(kill(-999999, 0) == -1 && errno == ESRCH);
  CHECK(kill(-1, 0) == -1 && errno == ENOSYS);
  CHECK(kill(INT_MIN, 0) == -1 && errno == ESRCH);
  CHECK(killpg(-1, 0) == -1 && errno == EINVAL);

  // With a FIFO end open, the root's registry holds the FIFO holder's row, yet no process call can
  // name it: it is no process, no group and no session.
  CHECK(mkfifo(HOLDER_FIFO, 0600) == 0);
  int fifo = open(HOLDER_FIFO, O_RDWR | O_CLOEXEC);
  CHECK(fifo >= 0);
  // A byte through the FIFO proves its pipe is live, and a live FIFO pipe's ends are held under
  // the holder's row, so the row exists while the probes below run.
  char sent = 'h', got = 0;
  CHECK(write(fifo, &sent, 1) == 1);
  CHECK(read(fifo, &got, 1) == 1 && got == sent);
  CHECK(kill(FIFO_HOLDER, 0) == -1 && errno == ESRCH);
  CHECK(kill(-FIFO_HOLDER, 0) == -1 && errno == ESRCH);
  CHECK(killpg(FIFO_HOLDER, 0) == -1 && errno == ESRCH);
  CHECK(getpgid(FIFO_HOLDER) == -1 && errno == ESRCH);
  CHECK(getsid(FIFO_HOLDER) == -1 && errno == ESRCH);
  CHECK(setpgid(FIFO_HOLDER, FIFO_HOLDER) == -1 && errno == ESRCH);
  int holder_status = 0;
  CHECK(waitpid(FIFO_HOLDER, &holder_status, WNOHANG) == -1 && errno == ECHILD);

  // Handled self-group signals dispatch before kill / killpg returns.
  struct sigaction action, old;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_usr1;
  sigemptyset(&action.sa_mask);
  CHECK(sigaction(SIGUSR1, &action, &old) == 0);
  CHECK(kill(0, SIGUSR1) == 0);
  CHECK(usr1_count == 1);
  CHECK(killpg(0, SIGUSR1) == 0);
  CHECK(usr1_count == 2);
  CHECK(sigaction(SIGUSR1, &old, NULL) == 0);

  // A child moved into its own group dies from a group SIGTERM via kill(-pgid).
  int32_t child = spawn_spinner(argv[0]);
  CHECK(child > 0);
  CHECK(getpgid(child) == self);
  CHECK(setpgid(child, child) == 0);
  CHECK(getpgid(child) == child);
  CHECK(getsid(child) == self);
  int moved = setpgid(child, FIFO_HOLDER);
  CHECK(moved == -1 && errno == EPERM);
  // A wrong move would leave the child out of kill(-child)'s reach and the wait below would hang.
  if (moved == 0) setpgid(child, child);
  CHECK(getpgid(child) == child);
  CHECK(kill(-child, SIGTERM) == 0);
  uint32_t code = 0;
  CHECK(wait_status(child, &code) == 1 && code == SIGTERM);
  CHECK(kill(-child, 0) == -1 && errno == ESRCH);

  // A second child moved into its own group dies from killpg(pgid, SIGTERM).
  int32_t second = spawn_spinner(argv[0]);
  CHECK(second > 0);
  CHECK(setpgid(second, second) == 0);
  CHECK(killpg(second, SIGTERM) == 0);
  code = 0;
  CHECK(wait_status(second, &code) == 1 && code == SIGTERM);
  CHECK(killpg(second, 0) == -1 && errno == ESRCH);

  CHECK(close(fifo) == 0);
  CHECK(unlink(HOLDER_FIFO) == 0);

  if (failures) printf("process-groups: %d failures\n", failures);
  else printf("process-groups: ok\n");
  return failures != 0;
}
