// Compare the fields procps reads on Linux and in the installed Wasm command.
#define _GNU_SOURCE
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "libc-fixture.h"

enum { STAT_FIELDS = 52, VSIZE = 23, RSS = 24, STATM_FIELDS = 7 };

static void read_proc(const char *path, char *buf, size_t capacity) {
  int fd = open(path, O_RDONLY);
  check(fd >= 0, path);
  size_t used = 0;
  for (;;) {
    ssize_t n = read(fd, buf + used, capacity - used);
    check(n >= 0, "read proc");
    if (!n)
      break;
    used += n;
    check(used < capacity, "proc file fits");
  }
  check(close(fd) == 0 && used && buf[used - 1] == '\n', "proc line");
  buf[used] = 0;
}

static char *numbers(char *line, uint64_t *fields, size_t count) {
  for (size_t i = 0; i < count; i++) {
    char *end;
    errno = 0;
    fields[i] = strtoull(line, &end, 10);
    check(end != line && !errno, "decimal field");
    line = end;
  }
  return line;
}

static void task_stat(uint64_t fields[STAT_FIELDS + 1]) {
  char buf[2048];
  read_proc("/proc/self/stat", buf, sizeof buf);
  char *end = strrchr(buf, ')');
  check(end && !strncmp(end, ") R ", 4), "running task");
  check(!strcmp(numbers(end + 4, fields + 4, STAT_FIELDS - 3), "\n"),
        "stat field count");
}

static void memory_counts(uint64_t *size, uint64_t *resident) {
  uint64_t stat[STAT_FIELDS + 1], statm[STATM_FIELDS];
  char buf[512];
  task_stat(stat);
  read_proc("/proc/self/statm", buf, sizeof buf);
  check(!strcmp(numbers(buf, statm, STATM_FIELDS), "\n"), "statm field count");
  check(!statm[4] && !statm[6], "unused statm fields");
  check(stat[VSIZE] == statm[0] * sysconf(_SC_PAGESIZE), "virtual bytes");
  check(stat[RSS] <= statm[0] && statm[1] <= statm[0], "resident pages");
#ifdef __wasi__
  check(statm[0] == __builtin_wasm_memory_size(0) && statm[1] == statm[0] &&
            stat[RSS] == statm[1], "linear pages");
  check(!statm[2] && !statm[3] && !statm[5], "unknown memory categories");
#endif
  *size = statm[0];
  *resident = statm[1];
}

enum { UTIME = 14, STIME = 15, CUTIME = 16, CSTIME = 17, CPU_FIELDS = 10 };

static uint64_t earn_user_tick(void) {
  uint64_t fields[STAT_FIELDS + 1];
  task_stat(fields);
  const uint64_t user = fields[UTIME], system = fields[STIME];
  volatile unsigned int work = 1;
  // Wait for an observable change. The fixture runner caps a missing update.
  do {
    for (unsigned i = 0; i < 1000000; i++)
      work = work * 3 + i;
    task_stat(fields);
    check(fields[UTIME] >= user && fields[STIME] >= system, "task CPU monotonic");
  } while (fields[UTIME] == user);
#ifdef __wasi__
  check(!fields[STIME] && !fields[CSTIME], "unknown kernel time");
#endif
  return fields[UTIME];
}

static uint64_t machine_time(double *idle) {
  static char buf[256 * 1024];
  uint64_t cpu[CPU_FIELDS];
  read_proc("/proc/stat", buf, sizeof buf);
  check(!strncmp(buf, "cpu ", 4), "cpu line");
  char *next = numbers(buf + 4, cpu, CPU_FIELDS);
  check(!strncmp(next, "\ncpu0 ", 6), "first cpu");
  const uint64_t total = cpu[0];
  while (next[0] == '\n' && !strncmp(next + 1, "cpu", 3))
    next = numbers(strchr(next, ' '), cpu, CPU_FIELDS);
  check(next[0] == '\n', "per-cpu columns");
  read_proc("/proc/uptime", buf, sizeof buf);
  double up;
  check(sscanf(buf, "%lf %lf", &up, idle) == 2 && up >= 0 && *idle >= 0,
        "uptime and idle");
  return total;
}

static void check_load(void) {
  char buf[256];
  double one, five, fifteen;
  unsigned running, tasks, last;
  read_proc("/proc/loadavg", buf, sizeof buf);
  check(sscanf(buf, "%lf %lf %lf %u/%u %u", &one, &five, &fifteen, &running,
               &tasks, &last) == 6 && one >= 0 && five >= 0 && fifteen >= 0 &&
            running <= tasks && tasks, "loadavg fields");
}

enum { TTY_NR = 7, TPGID = 8 };

static void check_terminal(uint64_t device, pid_t foreground) {
  uint64_t fields[STAT_FIELDS + 1];
  task_stat(fields);
  check(fields[TTY_NR] == device, "tty_nr matches the slave device");
  check((int64_t)fields[TPGID] == foreground, "tpgid matches tcgetpgrp");
}

static int terminal_session(void) {
  earn_user_tick();
  check(setsid() == getpid(), "start terminal session");
  check_terminal(0, -1);
  int master = posix_openpt(O_RDWR | O_NOCTTY);
  check(master >= 0 && grantpt(master) == 0 && unlockpt(master) == 0, "open pt");
  int slave = open(ptsname(master), O_RDWR | O_NOCTTY);
  check(slave >= 0, "open slave");
  check_terminal(0, -1);
  check(ioctl(slave, TIOCSCTTY, 0) == 0, "attach terminal");
  struct stat st;
  check(fstat(slave, &st) == 0 && st.st_rdev, "slave device");
  check(tcgetpgrp(slave) == getpgrp(), "foreground group");
  check_terminal(st.st_rdev, tcgetpgrp(slave));
  check(signal(SIGHUP, SIG_IGN) != SIG_ERR, "ignore hangup");
  check(ioctl(slave, TIOCNOTTY) == 0, "detach terminal");
  check_terminal(0, -1);
  check(close(slave) == 0 && close(master) == 0, "close pair");
  return 0;
}

extern char **environ;

int main(int argc, char **argv) {
  if (argc > 1)
    return terminal_session();
  check(sysconf(_SC_CLK_TCK) == 100, "clock ticks");
  double idle_before, idle_after;
  const uint64_t machine_before = machine_time(&idle_before);
  const uint64_t user = earn_user_tick();
  uint64_t size, resident, grown, touched;
  memory_counts(&size, &resident);
  const size_t bytes = 16 * 1024 * 1024;
  volatile unsigned char *p = malloc(bytes);
  check(p != NULL, "allocate pages");
  const long page = sysconf(_SC_PAGESIZE);
  check(page > 0, "page size");
  for (size_t i = 0; i < bytes; i += page)
    p[i] = 1;
  memory_counts(&grown, &touched);
  check(size && grown > size && touched >= resident && touched, "memory growth");
  free((void *)p);
  say("memory: stat bytes and pages agree with statm after growth\n");

  uint64_t before[STAT_FIELDS + 1], after[STAT_FIELDS + 1];
  task_stat(before);
  // The parent may already lead a process group. Its child can always call setsid.
  char *args[] = {argv[0], "tty", NULL};
  pid_t child;
  int status;
  check(posix_spawn(&child, argv[0], NULL, NULL, args, environ) == 0, "spawn session");
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) &&
            WEXITSTATUS(status) == 0, "terminal exit");
  say("tty: device and foreground group follow attachment and detachment\n");
  task_stat(after);
  check(after[CUTIME] > before[CUTIME] && after[CSTIME] >= before[CSTIME],
        "waited child CPU");
  const uint64_t machine_after = machine_time(&idle_after);
  check(machine_after >= machine_before && machine_after >= user + after[CUTIME],
        "machine includes reaped child");
  check(idle_after >= idle_before, "monotonic idle");
  check_load();
  say("cpu: active and reaped time, machine ticks, uptime and load\n");
  return 0;
}
