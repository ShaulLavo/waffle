// fstat of a pipe: both ends of pipe() and a spawned child's stdin read from a
// pipe report S_IFIFO, as on Linux. Built natively and as a Waffle command; both
// print libc-pipe-fstat.expected.
#include <spawn.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"

extern char **environ;

static void report(const char *label, int fd) {
  struct stat st;
  check(fstat(fd, &st) == 0, label);
  say("%s fifo=%d regular=%d socket=%d char=%d\n", label, S_ISFIFO(st.st_mode),
      S_ISREG(st.st_mode), S_ISSOCK(st.st_mode), S_ISCHR(st.st_mode));
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "child") == 0) {
    report("child-stdin", 0);
    return 0;
  }
  int ends[2];
  check(pipe(ends) == 0, "pipe");
  report("pipe-read", ends[0]);
  report("pipe-write", ends[1]);

  posix_spawn_file_actions_t actions;
  check(posix_spawn_file_actions_init(&actions) == 0, "file actions");
  check(posix_spawn_file_actions_adddup2(&actions, ends[0], 0) == 0, "adddup2");
  check(posix_spawn_file_actions_addclose(&actions, ends[0]) == 0, "addclose read");
  check(posix_spawn_file_actions_addclose(&actions, ends[1]) == 0, "addclose write");
  char *child_argv[] = {argv[0], "child", NULL};
  pid_t child;
  check(posix_spawn(&child, argv[0], &actions, NULL, child_argv, environ) == 0, "posix_spawn");
  posix_spawn_file_actions_destroy(&actions);
  check(close(ends[0]) == 0 && close(ends[1]) == 0, "close ends");

  int status;
  check(waitpid(child, &status, 0) == child, "waitpid");
  say("child exited=%d code=%d\n", WIFEXITED(status), WEXITSTATUS(status));
  return 0;
}
