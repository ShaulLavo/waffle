// Native Linux oracle for comm_write, including a file held past the reap.
#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

static void show(int fd, const char *state) {
  char name[64];
  ssize_t n = pread(fd, name, sizeof name, 0);
  assert(n > 0 && name[n-1] == '\n');
  printf("%s %.*s", state, (int)n, name);
}

static void denied(int fd) {
  assert(write(fd, "other", 5) == -1 && errno == EINVAL);
}

int main(void) {
  int start[2], finish[2];
  assert(pipe(start) == 0 && pipe(finish) == 0);
  int inherited = open("/proc/self/comm", O_WRONLY);
  assert(inherited >= 0);
  pid_t pid = fork();
  assert(pid >= 0);
  char path[128], c;
  if (!pid) {
    close(finish[1]);
    close(start[0]);
    denied(inherited);
    int self = open("/proc/self/comm", O_WRONLY | O_TRUNC);
    assert(self >= 0 && write(self, "short\0tail", 10) == 10);
    assert(write(start[1], "1", 1) == 1);
    assert(read(finish[0], &c, 1) == 1);
    snprintf(path, sizeof path, "/proc/%d/comm", getpid());
    int own = open(path, O_RDWR);
    assert(own >= 0 && write(own, "0123456789abcdefghi", 19) == 19);
    _exit(0);
  }
  close(inherited);
  close(start[1]);
  close(finish[0]);
  assert(read(start[0], &c, 1) == 1);
  close(start[0]);
  snprintf(path, sizeof path, "/proc/%d/comm", pid);
  int fd = open(path, O_RDWR);
  assert(fd >= 0);
  denied(fd);
  show(fd, "live EINVAL");
  assert(write(finish[1], "1", 1) == 1);
  close(finish[1]);
  siginfo_t info;
  assert(waitid(P_PID, pid, &info, WEXITED | WNOWAIT) == 0 && !info.si_status);
  denied(fd);
  show(fd, "zombie EINVAL");
  assert(waitpid(pid, NULL, 0) == pid);
  assert(write(fd, "other", 5) == -1 && errno == ESRCH);
  assert(open(path, O_RDONLY) == -1 && errno == ENOENT);
  puts("reaped ESRCH ENOENT");
  close(fd);
}
