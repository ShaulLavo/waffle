// Run as a non-root user: cc -Wall -Wextra -Werror procfs-held-stat.c -o probe && ./probe
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static void check(int ok) {
  if (ok) return;
  perror("procfs-held-stat");
  exit(1);
}

static int hold(pid_t pid, const char *entry) {
  char path[128];
  snprintf(path, sizeof path, "/proc/%d/%s", pid, entry);
  int fd = open(path, O_PATH | O_NOFOLLOW);
  check(fd >= 0);
  return fd;
}

static void show(int fd) {
  struct stat st;
  check(fstat(fd, &st) == 0);
  const char *owner = st.st_uid == getuid() && st.st_gid == getgid() ? "user" : "other";
  printf(" %s:%ld", owner, (long)st.st_size);
}

static void report(const char *label, int file, int exe, int status, int cmdline) {
  printf("%s", label);
  show(file);
  show(exe);
  show(status);
  show(cmdline);
  puts("");
}

int main(void) {
  int control[2], ready[2];
  check(getuid() != 0 && pipe(control) == 0 && pipe(ready) == 0);
  int file = open("/dev/null", O_WRONLY);
  check(file >= 0);
  char c;
  pid_t pid = fork();
  check(pid >= 0);
  if (!pid) {
    close(control[1]);
    close(ready[0]);
    if (read(control[0], &c, 1) != 1) _exit(1);
    close(file);
    if (write(ready[1], "x", 1) != 1) _exit(1);
    _exit(read(control[0], &c, 1) != 0);
  }
  close(control[0]);
  close(ready[1]);
  char name[32];
  snprintf(name, sizeof name, "fd/%d", file);
  close(file);
  int link = hold(pid, name), exe = hold(pid, "exe");
  int status = hold(pid, "status"), cmdline = hold(pid, "cmdline");
  report("live", link, exe, status, cmdline);
  check(write(control[1], "x", 1) == 1 && read(ready[0], &c, 1) == 1);
  report("closed", link, exe, status, cmdline);
  close(ready[0]);
  close(control[1]);
  siginfo_t info;
  check(waitid(P_PID, pid, &info, WEXITED | WNOWAIT) == 0 && !info.si_status);
  report("zombie", link, exe, status, cmdline);
  check(waitpid(pid, NULL, 0) == pid);
  report("reaped", link, exe, status, cmdline);
  close(link);
  close(exe);
  close(status);
  close(cmdline);
}
