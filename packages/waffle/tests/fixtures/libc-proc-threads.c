// Keep two siblings alive while the main thread reads the three views of the group.
#include <dirent.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <string.h>
#include "libc-fixture.h"

static atomic_int ready;
static atomic_int done;

static void *member(void *arg) {
  atomic_fetch_add(&ready, 1);
  while (!atomic_load(&done)) sched_yield();
  return arg;
}

static int stat_threads(void) {
  FILE *file = fopen("/proc/self/stat", "r");
  check(file != NULL, "open stat");
  char line[1024];
  check(fgets(line, sizeof line, file) != NULL, "read stat");
  check(fclose(file) == 0, "close stat");
  char *end = strrchr(line, ')');
  check(end != NULL, "stat comm");
  char *field = strtok(end + 1, " ");
  for (int n = 4; n <= 20; ++n) field = strtok(NULL, " ");
  check(field != NULL, "stat num_threads");
  return atoi(field);
}

static int status_threads(void) {
  FILE *file = fopen("/proc/self/status", "r");
  check(file != NULL, "open status");
  char line[1024];
  int count = 0;
  while (fgets(line, sizeof line, file)) {
    if (sscanf(line, "Threads: %d", &count) == 1) break;
  }
  check(fclose(file) == 0, "close status");
  return count;
}

static int list_tasks(void) {
  DIR *dir = opendir("/proc/self/task");
  check(dir != NULL, "open task");
  int count = 0;
  struct dirent *entry;
  errno = 0;
  while ((entry = readdir(dir))) {
    if (entry->d_name[0] == '.') continue;
    check(entry->d_name[0] && !entry->d_name[strspn(entry->d_name, "0123456789")], "numeric tid");
    ++count;
  }
  check(errno == 0 && closedir(dir) == 0, "list task");
  return count;
}

int main(void) {
  pthread_t a, b;
  check(pthread_create(&a, NULL, member, NULL) == 0, "start first");
  check(pthread_create(&b, NULL, member, NULL) == 0, "start second");
  while (atomic_load(&ready) != 2) sched_yield();
  say("stat=%d status=%d task=%d\n", stat_threads(), status_threads(), list_tasks());
  atomic_store(&done, 1);
  check(pthread_join(a, NULL) == 0 && pthread_join(b, NULL) == 0, "join");
  return 0;
}
