// Linux oracle for spawn-addopen.test.ts. Build with cc -Wall -O2 spawn-addopen.c -o addopen.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static void check(int ok) {
  if (!ok) exit(EXIT_FAILURE);
}

static void run(int writer, int duplicate, int close_first, const char *path, int expected) {
  posix_spawn_file_actions_t actions;
  check(posix_spawn_file_actions_init(&actions) == 0);
  check(posix_spawn_file_actions_adddup2(&actions, writer, 9) == 0);
  if (duplicate) check(posix_spawn_file_actions_adddup2(&actions, 9, 8) == 0);
  if (close_first) check(posix_spawn_file_actions_addclose(&actions, 9) == 0);
  check(posix_spawn_file_actions_addopen(&actions, 9, path, O_WRONLY, 0) == 0);

  char *argv[] = {"true", NULL};
  pid_t pid;
  int result = posix_spawn(&pid, "/bin/true", &actions, NULL, argv, environ);
  check(posix_spawn_file_actions_destroy(&actions) == 0);
  if (!result) {
    int status;
    check(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  }
  printf("dup=%d close=%d addopen(9, %s) = %d\n", duplicate, close_first, path, result);
  check(result == expected);
}

int main(void) {
  int ends[2];
  check(pipe(ends) == 0);
  int writer = fcntl(ends[1], F_DUPFD_CLOEXEC, 10);
  check(writer >= 10);
  run(writer, 0, 0, "/dev/fd/9", ENOENT);
  run(writer, 1, 0, "/dev/fd/9", ENOENT);
  run(writer, 1, 1, "/dev/fd/9", ENOENT);
  run(writer, 1, 0, "/dev/fd/8", 0);
  close(writer);
  close(ends[1]);
  close(ends[0]);
  return 0;
}
