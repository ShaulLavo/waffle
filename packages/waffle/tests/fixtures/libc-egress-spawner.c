// A stock program with no runtime_net imports: spawns argv[1..] and exits with its status.
#include <errno.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/wait.h>

extern char **environ;

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s PATH ARGS...\n", argv[0]);
    return 64;
  }
  pid_t child = -1;
  int rc = posix_spawn(&child, argv[1], NULL, NULL, argv + 1, environ);
  if (rc != 0) {
    fprintf(stderr, "posix_spawn: %d\n", rc);
    return 65;
  }
  int status = 0;
  if (waitpid(child, &status, 0) != child) {
    fprintf(stderr, "waitpid: %d\n", errno);
    return 66;
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
