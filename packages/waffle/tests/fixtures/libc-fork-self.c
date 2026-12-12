// A fork child reads its own task while running its first image, before exec or exit.
#define _GNU_SOURCE
#include <fcntl.h>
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

static void check_private_fd(pid_t parent) {
  int fd = open("/dev/null", O_RDONLY);
  check(fd >= 0, "open child descriptor");
  char path[64], target[128];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  check(readlink(path, target, sizeof target) > 0, "child descriptor listed");
  snprintf(path, sizeof path, "/proc/%d/fd/%d", (int)parent, fd);
  errno = 0;
  check(readlink(path, target, sizeof target) == -1 && errno == ENOENT, "parent descriptor absent");
  check(close(fd) == 0, "close child descriptor");
}

static void check_task_cwd(void) {
  int pid = (int)getpid();
  char path[64], cwd[64];
  snprintf(path, sizeof path, "/proc/self/task/%d", pid);
  check(chdir(path) == 0, "enter task directory");
  snprintf(path, sizeof path, "/proc/%d/task/%d", pid, pid);
  check(getcwd(cwd, sizeof cwd) && strcmp(cwd, path) == 0, "canonical task directory");
  int fd = open("status", O_RDONLY);
  check(fd >= 0 && close(fd) == 0, "open relative task status");
  check(chdir("..") == 0, "climb to task group");
  snprintf(path, sizeof path, "/proc/%d/task", pid);
  check(getcwd(cwd, sizeof cwd) && strcmp(cwd, path) == 0, "canonical task group");
}

int main(void) {
  check(chdir("/") == 0, "start at root");
  pid_t parent = getpid();
  pid_t child = fork();
  if (child == 0) {
    check_self(parent);
    check_private_fd(parent);
    check_task_cwd();
    _exit(3);
  }
  check(child > 0, "fork");
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 3,
        "reap fork child");
  char cwd[64];
  check(getcwd(cwd, sizeof cwd) && strcmp(cwd, "/") == 0, "parent cwd unchanged");
  check_self(getppid());
  check_task_cwd();
  say("fork child and parent can walk their task directories\n");
  say("fork child and parent each read their own stat\n");
  return 0;
}
