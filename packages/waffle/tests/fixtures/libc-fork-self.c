// A fork child reads its own task while running its first image, before exec or exit.
#define _GNU_SOURCE
#include <sys/wait.h>
#include <string.h>
#include "libc-fixture.h"

static void check_self(pid_t parent) {
  char target[32];
  ssize_t length = readlink("/proc/self", target, sizeof target - 1);
  check(length > 0, "readlink self");
  target[length] = 0;
  check(atoi(target) == getpid(), "self link pid");
  FILE *file = fopen("/proc/self/stat", "r");
  check(file != NULL, "open self stat");
  char line[1024];
  check(fgets(line, sizeof line, file) && fclose(file) == 0, "read self stat");
  const char *end = strrchr(line, ')');
  char state;
  int ppid;
  check(end != NULL && sscanf(end + 1, " %c %d", &state, &ppid) == 2, "parse self stat");
  check(atoi(line) == getpid() && ppid == parent && state == 'R', "self identity");
}

int main(void) {
  pid_t parent = getpid();
  pid_t child = fork();
  if (child == 0) {
    check_self(parent);
    _exit(3);
  }
  check(child > 0, "fork");
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 3,
        "reap fork child");
  check_self(getppid());
  say("fork child and parent each read their own stat\n");
  return 0;
}
