#include "fixture.h"
#include <fcntl.h>
#include <spawn.h>
#include <sys/wait.h>

enum { child_status = 17, normal_status = 31, immediate_status = 32 };
static int inherited;

static void *spawn(void *path) {
  char descriptor[32];
  snprintf(descriptor, sizeof descriptor, "%d", inherited);
  char *args[] = {path, "child", descriptor, NULL};
  char *env[] = {NULL};
  pid_t pid;
  REQUIRE(posix_spawn(&pid, path, NULL, NULL, args, env) == 0);
  int status;
  REQUIRE(waitpid(pid, &status, 0) == pid);
  REQUIRE(WIFEXITED(status) && WEXITSTATUS(status) == child_status);
  say("waited %d\n", WEXITSTATUS(status));
  return NULL;
}

static void on_exit_handler(void) { say("atexit\n"); }

static atomic_int active;
static void *spin(void *unused) {
  atomic_store(&active, 1);
  while (atomic_load(&active)) {}
  return unused;
}

static void *terminate(void *mode) {
  while (!atomic_load(&active)) {}
  say("terminating\n");
  if (!strcmp(mode, "exit")) exit(normal_status);
  _exit(immediate_status);
}

int main(int argc, char **argv) {
  REQUIRE(argc >= 2);
  if (!strcmp(argv[1], "child")) {
    char byte;
    REQUIRE(argc == 3);
    REQUIRE(read(atoi(argv[2]), &byte, 1) == 1);
    say("child read %c\n", byte);
    return child_status;
  }
  if (!strcmp(argv[1], "spawn")) {
    inherited = open("inherited", O_CREAT | O_TRUNC | O_RDWR, 0600);
    REQUIRE(inherited >= 0 && pwrite(inherited, "xy", 2, 0) == 2);
    join(start(spawn, argv[0]));
    char byte;
    REQUIRE(read(inherited, &byte, 1) == 1 && byte == 'y');
    REQUIRE(close(inherited) == 0);
    say("parent read %c\n", byte);
    return 0;
  }
  REQUIRE(!strcmp(argv[1], "exit") || !strcmp(argv[1], "_exit"));
  REQUIRE(atexit(on_exit_handler) == 0);
  start(spin, NULL);
  join(start(terminate, argv[1]));
  return 2;
}
