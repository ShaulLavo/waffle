// Like a shell's (exit 3) &: inspect the unreaped child's own start tick.
#define _GNU_SOURCE
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include "libc-fixture.h"

static unsigned long long start_tick(const char *path, int zombie) {
  FILE *file = fopen(path, "r");
  check(file != NULL, "open stat");
  char line[1024];
  check(fgets(line, sizeof line, file) != NULL, "read stat");
  check(fclose(file) == 0, "close stat");
  char *end = strrchr(line, ')');
  check(end != NULL, "stat comm");
  char *field = strtok(end + 1, " ");
  check(field && (!zombie || *field == 'Z'), "stat state");
  for (int n = 4; n <= 22; ++n)
    field = strtok(NULL, " ");
  check(field != NULL, "stat starttime");
  return strtoull(field, NULL, 10);
}

int main(void) {
  unsigned long long parent = start_tick("/proc/self/stat", 0);
  // Separate the two birth times by more than one USER_HZ tick.
  const struct timespec pause = {.tv_nsec = 30000000};
  check(nanosleep(&pause, NULL) == 0, "cross tick");
  pid_t child = fork();
  if (child == 0) _exit(3);
  check(child > 0, "fork");
  siginfo_t info = {0};
  check(waitid(P_PID, (id_t)child, &info, WEXITED | WNOWAIT) == 0, "peek exit");
  char path[64];
  snprintf(path, sizeof path, "/proc/%d/stat", (int)child);
  unsigned long long started = start_tick(path, 1);
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 3,
        "reap child");
  say("zombie started after parent: %d\n", started > parent);
  return 0;
}
