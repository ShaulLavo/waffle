// Native Linux: cc -O2 -Wall -Werror procfs-fd-stat.c -o probe && ./probe
#define _GNU_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include "libc-fixture.h"

static int count_fds(int fd) {
  DIR *dir = fdopendir(dup(fd));
  check(dir != NULL, "list descriptors");
  int count = 0;
  errno = 0;
  struct dirent *ent;
  while ((ent = readdir(dir))) {
    if (ent->d_name[0] != '.') ++count;
  }
  check(!errno && closedir(dir) == 0, "finish listing descriptors");
  return count;
}

int main(void) {
  int done[2], ready[2];
  check(pipe(done) == 0 && pipe(ready) == 0, "pipe");
  pid_t child = fork();
  if (!child) {
    char c;
    close(done[1]);
    close(ready[0]);
    if (write(ready[1], "x", 1) != 1) _exit(1);
    _exit(read(done[0], &c, 1) != 0);
  }
  check(child > 0, "fork");
  close(done[0]);
  char path[64];
  snprintf(path, sizeof path, "/proc/%d", (int)child);
  int pid = open(path, O_RDONLY | O_DIRECTORY);
  check(pid >= 0, "open pid directory");
  int fds = openat(pid, "fd", O_RDONLY | O_DIRECTORY);
  check(fds >= 0, "open fd directory");
  struct stat st;
  // The child keeps its descriptors unchanged while waiting for EOF.
  close(ready[1]);
  char c;
  check(read(ready[0], &c, 1) == 1, "child ready");
  close(ready[0]);
  int count = count_fds(fds);
  check(count > 0 && fstat(fds, &st) == 0 && st.st_size == count, "live fd count");
  check(lseek(fds, 7, SEEK_END) == 7, "live seek origin");
  say("live count\n");
  close(done[1]);
  siginfo_t info = {0};
  check(waitid(P_PID, (id_t)child, &info, WEXITED | WNOWAIT) == 0 && !info.si_status, "peek");
  check(fstat(fds, &st) == 0, "stat zombie fd directory");
  check(lseek(fds, 4, SEEK_END) == 4, "zombie seek origin");
  say("zombie %ld\n", (long)st.st_size);
  check(waitpid(child, NULL, 0) == child, "reap");
  check(fstat(fds, &st) == -1 && errno == ENOENT, "reaped fd directory");
  check(fstat(pid, &st) == 0 && !st.st_uid && !st.st_gid, "reaped pid directory");
  check(lseek(fds, 7, SEEK_END) == 7, "seek after reap");
  say("reaped ENOENT root\n");
  check(close(fds) == 0 && close(pid) == 0, "close directory handles");
  return 0;
}
