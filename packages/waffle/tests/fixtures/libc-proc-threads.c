// Keep two siblings alive while the main thread reads the three views of the group.
#include <dirent.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <string.h>
#include <time.h>
#include "libc-fixture.h"

static atomic_int ready;
static atomic_int done;

static void *member(void *gate) {
  if (gate) {
    check(pthread_mutex_lock(gate) == 0, "lock");
    check(pthread_mutex_unlock(gate) == 0, "unlock");
  }
  atomic_fetch_add(&ready, 1);
  while (!atomic_load(&done)) {}
  return NULL;
}

static int stat_threads(const char *path, char *state) {
  FILE *file = fopen(path, "r");
  check(file != NULL, "open stat");
  char line[1024];
  check(fgets(line, sizeof line, file) != NULL, "read stat");
  check(fclose(file) == 0, "close stat");
  char *end = strrchr(line, ')');
  check(end && end[1] == ' ' && end[2], "stat comm and state");
  *state = end[2];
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

static void name_task(const char *dir, const char *name) {
  char path[96];
  snprintf(path, sizeof path, "%s/comm", dir);
  int fd = open(path, O_WRONLY);
  check(fd >= 0, "open comm");
  size_t length = strlen(name);
  check(write(fd, name, length) == (ssize_t)length, "write comm");
  check(close(fd) == 0, "close comm");
}

static void expect_prefix(const char *dir, const char *file, const char *prefix) {
  char path[96], line[128];
  snprintf(path, sizeof path, "%s/%s", dir, file);
  FILE *in = fopen(path, "r");
  check(in != NULL, path);
  check(fgets(line, sizeof line, in) != NULL, "read task name");
  check(fclose(in) == 0, "close task file");
  if (strncmp(line, prefix, strlen(prefix)) != 0) {
    say("FAILED %s expected prefix [%s] got [%s]\n", path, prefix, line);
    _exit(1);
  }
}

static void expect_name(const char *dir, int tid, const char *name) {
  char prefix[64];
  snprintf(prefix, sizeof prefix, "%s\n", name);
  expect_prefix(dir, "comm", prefix);
  snprintf(prefix, sizeof prefix, "Name:\t%s\n", name);
  expect_prefix(dir, "status", prefix);
  snprintf(prefix, sizeof prefix, "%d (%s) ", tid, name);
  expect_prefix(dir, "stat", prefix);
}

static void check_names(int leader, int waiter, int busy) {
  char main_task[64], member[64], alias[64], sibling[64];
  snprintf(main_task, sizeof main_task, "/proc/self/task/%d", leader);
  snprintf(member, sizeof member, "/proc/self/task/%d", waiter);
  snprintf(alias, sizeof alias, "/proc/%d", waiter);
  snprintf(sibling, sizeof sibling, "/proc/self/task/%d", busy);
  expect_name(member, waiter, "leader");
  name_task(member, "waiter");
  expect_name(member, waiter, "waiter");
  expect_name("/proc/self", leader, "leader");
  expect_name(main_task, leader, "leader");
  expect_name(sibling, busy, "leader");
  name_task("/proc/self", "changed");
  expect_name("/proc/self", leader, "changed");
  expect_name(main_task, leader, "changed");
  expect_name(member, waiter, "waiter");
  expect_name(alias, waiter, "waiter");
  name_task(alias, "renamed");
  expect_name(member, waiter, "renamed");
  expect_name(alias, waiter, "renamed");
  expect_name(sibling, busy, "leader");
  expect_name("/proc/self", leader, "changed");
  say("leader and siblings keep separate names through both task paths\n");
}

static int list_tasks(int leader, int known, int *sibling) {
  DIR *dir = opendir("/proc/self/task");
  check(dir != NULL, "open task");
  int count = 0;
  struct dirent *entry;
  errno = 0;
  while ((entry = readdir(dir))) {
    if (entry->d_name[0] == '.') continue;
    check(entry->d_name[0] && !entry->d_name[strspn(entry->d_name, "0123456789")], "numeric tid");
    int tid = atoi(entry->d_name);
    if (sibling && tid != leader && tid != known) *sibling = tid;
    ++count;
  }
  check(errno == 0 && closedir(dir) == 0, "list task");
  return count;
}

int main(void) {
  pthread_t a, b;
  pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
  int leader = 0;
  check(list_tasks(0, 0, &leader) == 1 && leader, "find leader");
  name_task("/proc/self", "leader");
  check(pthread_mutex_lock(&gate) == 0, "hold waiter");
  check(pthread_create(&a, NULL, member, &gate) == 0, "start first");
  int tid = 0;
  check(list_tasks(leader, 0, &tid) == 2 && tid, "find waiter");
  char path[64], state;
  snprintf(path, sizeof path, "/proc/self/task/%d/stat", tid);
  check(pthread_create(&b, NULL, member, NULL) == 0, "start second");
  while (!atomic_load(&ready)) sched_yield();
  // Wait for the mutex slow path. A missing transition must not hang the fixture.
  const time_t deadline = time(NULL) + 60;
  do {
    check(time(NULL) < deadline, "waiter never slept");
    check(stat_threads(path, &state) == 3, "waiter group size");
  } while (state == 'R');
  check(state == 'S', "sleeping waiter");
  int threads = stat_threads("/proc/self/stat", &state);
  check(state == 'R', "running leader");
  int busy = 0;
  int tasks = list_tasks(leader, tid, &busy);
  check(tasks == 3 && busy, "find busy sibling");
  say("stat=%d status=%d task=%d\n", threads, status_threads(), tasks);
  check_names(leader, tid, busy);
  check(pthread_mutex_unlock(&gate) == 0, "wake waiter");
  while (atomic_load(&ready) != 2) sched_yield();
  check(stat_threads(path, &state) == 3 && state == 'R', "running waiter");
  say("waiter sleeps and wakes while leader runs\n");
  atomic_store(&done, 1);
  check(pthread_join(a, NULL) == 0 && pthread_join(b, NULL) == 0, "join");
  check(pthread_mutex_destroy(&gate) == 0, "destroy mutex");
  return 0;
}
