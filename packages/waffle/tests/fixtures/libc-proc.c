// Compare the fields procps reads on Linux and in the installed Wasm command.
#include <fcntl.h>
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

int main(void) {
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
  return 0;
}
