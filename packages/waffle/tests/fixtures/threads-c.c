#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef __wasi__
#include <stdlib.h>
#include <sys/utsname.h>
#include <wasi/api.h>
#endif
#include <netdb.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>

static _Atomic uint32_t main_static = 17;
static const uint32_t main_sentinel = 0x51a7c0de;
static _Thread_local uint32_t tls_value;
static _Atomic uint32_t progress;
static _Atomic uint32_t expected_progress;
static _Atomic uint32_t ready;
static _Atomic uint32_t release_children;
static _Atomic uintptr_t stack_addresses[2];
static _Atomic uintptr_t tls_addresses[2];

#ifdef __wasi__
// fchdir itself rejects negative fds before calling the linked startup object's hook.
extern __wasi_errno_t __waffle_fchdir_hook(__wasi_fd_t fd);

static const int root_fd = 3;
static char child_mode[] = "inherited";
static int check_cwd;

static void expect_cwd(const char *path) {
  char cwd[64];
  assert(getcwd(cwd, sizeof(cwd)) != NULL && strcmp(cwd, path) == 0);
}

static void read_note(int dir, const char *path) {
  int fd = openat(dir, path, O_RDONLY);
  assert(fd >= 0);
  char note[16];
  assert(read(fd, note, sizeof(note)) == strlen("original"));
  assert(memcmp(note, "original", strlen("original")) == 0);
  assert(close(fd) == 0);
}

// libc uses fdstat on AT_FDCWD to choose open rights. It is never a real fd.
static __wasi_fdstat_t check_operands(void) {
  __wasi_fdstat_t root, cwd;
  __wasi_prestat_t preopen;
  assert(__wasi_fd_prestat_get(root_fd, &preopen) == 0);
  assert(__wasi_fd_fdstat_get(root_fd, &root) == 0);
  assert(__wasi_fd_fdstat_get(AT_FDCWD, &cwd) == 0);
  assert(cwd.fs_filetype == __WASI_FILETYPE_DIRECTORY);
  assert(cwd.fs_rights_base == root.fs_rights_base);
  assert(cwd.fs_rights_inheriting == root.fs_rights_inheriting);
  assert(__wasi_fd_prestat_get(AT_FDCWD, &preopen) == __WASI_ERRNO_BADF);
  assert(__wasi_fd_fdstat_set_rights(AT_FDCWD, 0, 0) == __WASI_ERRNO_BADF);
  assert(close(AT_FDCWD) == -1 && errno == EBADF);
  assert(fchdir(AT_FDCWD) == -1 && errno == EBADF);
  assert(__waffle_fchdir_hook(AT_FDCWD) == __WASI_ERRNO_BADF);
  assert(openat(-1, "read", O_RDONLY) == -1 && errno == EBADF);
  return root;
}

static void inherited(void) {
  __wasi_fdstat_t root = check_operands();
  assert(!(root.fs_rights_base & __WASI_RIGHTS_PATH_CREATE_FILE));
  assert(!(root.fs_rights_inheriting & __WASI_RIGHTS_FD_WRITE));
  expect_cwd("/after");
  read_note(root_fd, "after/read");
  read_note(AT_FDCWD, "read");
  assert(open("new", O_CREAT | O_RDONLY, 0600) == -1 && errno == ENOTCAPABLE);
  assert(openat(root_fd, "after/new", O_CREAT | O_RDONLY, 0600) == -1 && errno == ENOTCAPABLE);
}

static void spawn_restricted(void) {
  __wasi_fdstat_t root = check_operands();
  assert(root.fs_rights_base & __WASI_RIGHTS_PATH_CREATE_FILE);
  assert(root.fs_rights_inheriting & __WASI_RIGHTS_FD_WRITE);
  assert(__wasi_fd_fdstat_set_rights(root_fd,
      root.fs_rights_base & ~__WASI_RIGHTS_PATH_CREATE_FILE,
      root.fs_rights_inheriting & ~__WASI_RIGHTS_FD_WRITE) == 0);
  char *args[] = {"/bin/c-threads", child_mode, NULL};
  char *env[] = {NULL};
  pid_t pid;
  assert(posix_spawn(&pid, args[0], NULL, NULL, args, env) == 0);
  int status;
  assert(waitpid(pid, &status, 0) == pid);
  assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

// Only the second pthread runs this check. The host supplies independent procfs readings.
static void check_system_info(void) {
  const char *cpus = getenv("WAFFLE_TEST_CPUS");
  const char *release = getenv("WAFFLE_TEST_RELEASE");
  assert(cpus && release);
  long expected = strtol(cpus, NULL, 10);
  assert(expected > 0);
  assert(sysconf(_SC_NPROCESSORS_CONF) == expected);
  assert(sysconf(_SC_NPROCESSORS_ONLN) == expected);
  struct utsname info;
  assert(uname(&info) == 0);
  assert(strcmp(info.release, release) == 0);
}

static void follow_cwd(void) {
  check_system_info();
  expect_cwd("/before");
  read_note(AT_FDCWD, "note");
  assert(write(STDERR_FILENO, "R", 1) == 1);
  char ack;
  assert(read(STDIN_FILENO, &ack, 1) == 1 && ack == 'G');
  expect_cwd("/after");
  read_note(AT_FDCWD, "note");
  assert(rename("note", "read") == 0);
  spawn_restricted();
  assert(fchdir(root_fd) == 0);
  assert(close(root_fd) == 0);
  __wasi_fdstat_t cwd;
  assert(__wasi_fd_fdstat_get(AT_FDCWD, &cwd) == __WASI_ERRNO_BADF);
}
#endif

static void wait_for_release(void) {
  while (atomic_load_explicit(&release_children, memory_order_seq_cst) == 0) sched_yield();
}

static void *child(void *argument) {
  const uint32_t id = (uint32_t)(uintptr_t)argument;
  volatile uint32_t stack[4] = {id, id + 1, id + 2, id + 3};
  assert(atomic_load_explicit(&main_static, memory_order_seq_cst) == main_sentinel);
  tls_value = 100 + id;
  // h_errno is per thread: this thread starts at 0 although the main thread set NO_DATA, and
  // the failed lookup's value stays on this thread. The stock resolver stub answers NO_RECOVERY
  // and a host resolver HOST_NOT_FOUND or TRY_AGAIN; neither answers NO_DATA for a missing name.
  assert(h_errno == 0);
  assert(gethostbyname("a.test") == NULL);
  const int lookup_errno = h_errno;
  assert(lookup_errno != 0 && lookup_errno != NO_DATA);
  atomic_store_explicit(&stack_addresses[id - 1], (uintptr_t)&stack[0], memory_order_seq_cst);
  atomic_store_explicit(&tls_addresses[id - 1], (uintptr_t)&tls_value, memory_order_seq_cst);
  atomic_fetch_add_explicit(&progress, 1, memory_order_seq_cst);
#ifdef __wasi__
  if (check_cwd && id == 1) assert(chdir("/before") == 0);
#endif
  atomic_fetch_add_explicit(&ready, 1, memory_order_seq_cst);
  wait_for_release();
#ifdef __wasi__
  if (check_cwd && id == 2) follow_cwd();
#endif
  assert(atomic_load_explicit(&progress, memory_order_seq_cst) ==
         atomic_load_explicit(&expected_progress, memory_order_seq_cst));
  assert(stack[0] == id);
  assert(tls_value == 100 + id);
  assert(h_errno == lookup_errno);
  return (void *)(uintptr_t)(100 + id);
}

static void reset_pair(uint32_t expected) {
  atomic_store_explicit(&expected_progress, expected, memory_order_seq_cst);
  atomic_store_explicit(&progress, 0, memory_order_seq_cst);
  atomic_store_explicit(&ready, 0, memory_order_seq_cst);
  atomic_store_explicit(&release_children, 0, memory_order_seq_cst);
  atomic_store_explicit(&stack_addresses[0], 0, memory_order_seq_cst);
  atomic_store_explicit(&stack_addresses[1], 0, memory_order_seq_cst);
  atomic_store_explicit(&tls_addresses[0], 0, memory_order_seq_cst);
  atomic_store_explicit(&tls_addresses[1], 0, memory_order_seq_cst);
}

static void pair(void) {
  pthread_t first, second;
  void *first_result = NULL;
  void *second_result = NULL;
  reset_pair(2);
  assert(pthread_create(&first, NULL, child, (void *)(uintptr_t)1) == 0);
  assert(pthread_create(&second, NULL, child, (void *)(uintptr_t)2) == 0);
  while (atomic_load_explicit(&ready, memory_order_seq_cst) != 2) sched_yield();
#ifdef __wasi__
  if (check_cwd) expect_cwd("/before");
#endif
  const uintptr_t first_stack = atomic_load_explicit(&stack_addresses[0], memory_order_seq_cst);
  const uintptr_t second_stack = atomic_load_explicit(&stack_addresses[1], memory_order_seq_cst);
  const uintptr_t first_tls = atomic_load_explicit(&tls_addresses[0], memory_order_seq_cst);
  const uintptr_t second_tls = atomic_load_explicit(&tls_addresses[1], memory_order_seq_cst);
  assert(first_stack != 0 && second_stack != 0 && first_stack != second_stack);
  assert(first_tls != 0 && second_tls != 0 && first_tls != second_tls);
  atomic_store_explicit(&release_children, 1, memory_order_seq_cst);
  assert(pthread_join(first, &first_result) == 0);
  assert(pthread_join(second, &second_result) == 0);
  assert((uintptr_t)first_result == 101);
  assert((uintptr_t)second_result == 102);
  assert(atomic_load_explicit(&progress, memory_order_seq_cst) == 2);
  assert(tls_value == 901);
  assert(h_errno == NO_DATA);
  assert(atomic_load_explicit(&main_static, memory_order_seq_cst) == main_sentinel);
}

static void *nested_outer(void *unused) {
  pthread_t inner;
  void *result = NULL;
  (void)unused;
  tls_value = 701;
  assert(pthread_create(&inner, NULL, child, (void *)(uintptr_t)1) == 0);
  while (atomic_load_explicit(&ready, memory_order_seq_cst) != 1) sched_yield();
  atomic_store_explicit(&release_children, 1, memory_order_seq_cst);
  assert(pthread_join(inner, &result) == 0);
  assert((uintptr_t)result == 101);
  assert(tls_value == 701);
  return NULL;
}

static void nested(void) {
  pthread_t outer;
  reset_pair(1);
  assert(pthread_create(&outer, NULL, nested_outer, NULL) == 0);
  assert(pthread_join(outer, NULL) == 0);
  assert(atomic_load_explicit(&progress, memory_order_seq_cst) == 1);
  assert(tls_value == 901);
  assert(h_errno == NO_DATA);
  assert(atomic_load_explicit(&main_static, memory_order_seq_cst) == main_sentinel);
}

static int run_mode(const char *mode) {
  atomic_store_explicit(&main_static, main_sentinel, memory_order_seq_cst);
  tls_value = 901;
  h_errno = NO_DATA;
  if (mode[0] == 'p' && mode[1] == 'a' && mode[2] == 'i' && mode[3] == 'r' && mode[4] == '\0') {
#ifdef __wasi__
    check_cwd = 1;
#endif
    pair();
#ifdef __wasi__
    expect_cwd("/");
#endif
  } else if (mode[0] == 'r' && mode[1] == 'e' && mode[2] == 'p' && mode[3] == 'e' && mode[4] == 'a' && mode[5] == 't' && mode[6] == '\0') {
    for (int i = 0; i < 8; i++) pair();
  } else if (mode[0] == 'n' && mode[1] == 'e' && mode[2] == 's' && mode[3] == 't' && mode[4] == 'e' && mode[5] == 'd' && mode[6] == '\0') {
    nested();
  } else {
    return 2;
  }
  puts("c-threads-ok");
  return 0;
}

int main(int argc, char **argv) {
  if (argc > 2) return 2;
#ifdef __wasi__
  if (argc == 2 && strcmp(argv[1], child_mode) == 0) {
    inherited();
    return 0;
  }
#endif
  return run_mode(argc == 2 ? argv[1] : "pair");
}
