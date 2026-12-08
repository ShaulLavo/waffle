// Full S2q matrix fixture for Waffle's opt-in single-call fork() macro.
// Built across -O0, -O2, -Oz -flto, each with and without wasm-opt, against
// Waffle's patched wasi-libc sysroot with -D_WAFFLE_FORK_PROFILE,
// waffle-command-cwd.o, waffle-process.o, waffle-fork.o and -lsetjmp.
#define _GNU_SOURCE
#include <errno.h>
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"

static const char *self_path;

static uintptr_t read_stack_pointer(void) {
  uintptr_t value;
  __asm__ volatile(".globaltype __stack_pointer, i32\n\t"
                   "global.get __stack_pointer\n\t"
                   "local.set %0"
                   : "=r"(value));
  return value;
}

__attribute__((noinline)) static uintptr_t frame_probe(void) {
  volatile char slot = 0;
  uintptr_t address = (uintptr_t)&slot;
  return address;
}

static int reap_exit(pid_t pid) {
  int status = 0;
  pid_t got = waitpid(pid, &status, 0);
  check(got == pid, "waitpid returned expected child");
  check(WIFEXITED(status), "child exited normally");
  return WEXITSTATUS(status);
}

static void exec_self_exit(const char *code_str) {
  char *argv[] = {(char *)self_path, "child-exit", (char *)code_str, NULL};
  char *envp[] = {NULL};
  execve(self_path, argv, envp);
}

// ---------- 1: basic ----------
static void test_basic(void) {
  pid_t parent = getpid();
  pid_t pid = fork();
  if (pid == 0) {
    check(getpid() != parent && getppid() == parent, "child pid/ppid");
    _exit(7);
  }
  check(pid > 0 && pid != parent, "parent got child pid");
  check(getpid() == parent, "parent pid restored");
  check(reap_exit(pid) == 7, "basic child exit 7");
  say("s2q basic: ok\n");
}

// ---------- 2: Git expression shapes ----------
struct child_process {
  int argc;
  pid_t pid;
  int err;
};

__attribute__((noinline)) static int start_child_shape(struct child_process *cmd) {
  cmd->pid = fork();
  if (!cmd->pid) {
    exec_self_exit("11");
    _exit(99);
  }
  return cmd->pid < 0 ? -1 : 0;
}

static void test_forms(void) {
  struct child_process cmd = {3, -7, 0};
  check(start_child_shape(&cmd) == 0 && cmd.pid > 0 && cmd.argc == 3, "cmd->pid = fork()");
  check(reap_exit(cmd.pid) == 11, "cmd exec exit 11");

  pid_t pid = -1;
  if ((pid = fork()) == 0)
    _exit(21);
  check(pid > 0 && reap_exit(pid) == 21, "if-assign fork exit 21");

  pid_t switched = -1;
  switch ((switched = fork())) {
  case -1:
    check(0, "switch fork failed");
    break;
  case 0:
    _exit(22);
    break;
  default:
    check(switched > 0 && reap_exit(switched) == 22, "switch fork exit 22");
    break;
  }
  say("s2q forms: ok\n");
}

// ---------- 3: repeated forks ----------
static void test_loop(void) {
  pid_t last = 0;
  int count = 0;
  for (int i = 0; i < 40; i++) {
    pid_t pid = fork();
    if (pid == 0) {
      if ((i % 10) == 0) {
        exec_self_exit("33");
        _exit(99);
      }
      _exit(i & 0x7f);
    }
    check(pid > last, "loop monotonic pid");
    check(i == count, "loop counter preserved");
    int expected = (i % 10) == 0 ? 33 : (i & 0x7f);
    check(reap_exit(pid) == expected, "loop child exit");
    last = pid;
    count++;
  }
  say("s2q loop: %d\n", count);
}

// ---------- 4: exec failure, retry, success ----------
static int exec_failures_global;

static void test_exec_retry(void) {
  exec_failures_global = 0;
  pid_t pid = fork();
  if (pid == 0) {
    char *bad_argv[] = {"/missing/one", NULL};
    char *bad_env[] = {NULL};
    int first = execve("/missing/one", bad_argv, bad_env);
    int first_errno = errno;
    exec_failures_global++;
    check(first == -1 && first_errno == ENOENT, "first exec ENOENT");
    int second = execve("/missing/two", bad_argv, bad_env);
    check(second == -1 && errno == ENOENT, "second exec ENOENT");
    exec_failures_global++;
    exec_self_exit("17");
    _exit(99);
  }
  check(pid > 0 && reap_exit(pid) == 17, "exec_retry child exit 17");
  check(exec_failures_global == 0, "child global write did not survive");
  say("s2q exec_retry: ok\n");
}

// ---------- 5: nested fork refused (EAGAIN) followed by landing ----------
__attribute__((noinline)) static int try_nested_deeper(void) {
  pid_t nested = fork();
  if (nested == 0)
    _exit(99);
  return nested == -1 ? errno : -nested;
}

static void test_nested(void) {
  pid_t pid = fork();
  if (pid == 0) {
    errno = 0;
    pid_t in_frame = fork();
    check(in_frame == -1 && errno == EAGAIN, "same-frame nested fork EAGAIN");
    int deeper = try_nested_deeper();
    check(deeper == EAGAIN, "deeper nested fork EAGAIN");
    _exit(5);
  }
  check(pid > 0 && reap_exit(pid) == 5, "nested first exit 5");
  pid_t again = fork();
  if (again == 0)
    _exit(6);
  check(again > pid && reap_exit(again) == 6, "fork after nested refusal exit 6");
  say("s2q nested: ok\n");
}

// ---------- 6: deep frames + intermediate/recursive setjmp ----------
static volatile int deep_mode;

__attribute__((noinline)) static void deep_end(int depth) {
  char pad[200];
  memset(pad, depth, sizeof pad);
  if (deep_mode == 0)
    _exit(depth);
  if (pad[0] == depth)
    exec_self_exit("29");
  _exit(99);
}

__attribute__((noinline)) static void deep_recurse(int depth) {
  char buffer[64];
  snprintf(buffer, sizeof buffer, "depth %d", depth);
  if (depth == 0) {
    deep_end((int)strlen(buffer));
    return;
  }
  deep_recurse(depth - 1);
}

__attribute__((noinline)) static void intermediate_setjmp(int depth) {
  jmp_buf local;
  volatile int rounds = 0;
  if (setjmp(local) == 0) {
    rounds++;
    longjmp(local, 1);
  }
  check(rounds == 1, "intermediate local longjmp");
  jmp_buf second;
  if (setjmp(second) != 0)
    check(0, "foreign longjmp landed in intermediate frame");
  deep_recurse(depth);
}

__attribute__((noinline)) static void recursive_setjmp(int depth) {
  jmp_buf here;
  if (setjmp(here) != 0)
    check(0, "foreign longjmp matched recursive setjmp");
  if (depth == 0) {
    intermediate_setjmp(6);
    return;
  }
  recursive_setjmp(depth - 1);
}

static void test_deep(void) {
  for (int mode = 0; mode < 2; mode++) {
    deep_mode = mode;
    uintptr_t sp_before = read_stack_pointer();
    uintptr_t probe = frame_probe();
    pid_t pid = fork();
    if (pid == 0)
      recursive_setjmp(4);
    check(pid > 0, "deep fork pid");
    check(read_stack_pointer() == sp_before, "deep sp preserved");
    check(frame_probe() == probe, "deep frame probe preserved");
    check(reap_exit(pid) == (mode == 0 ? 7 : 29), "deep child exit");
  }
  say("s2q deep: ok\n");
}

// ---------- 7: parent state after landing ----------
static int counter_global = 11;
static void parent_die(void) {}
static void child_die(void) {}
static void (*die_routine)(void) = parent_die;
static void set_die_routine(void (*routine)(void)) { die_routine = routine; }

static void test_state(void) {
  char *heap = malloc(4096);
  check(heap != NULL, "malloc");
  memset(heap, 0x5a, 4096);
  char frame_buffer[128];
  memset(frame_buffer, 0x33, sizeof frame_buffer);
  volatile int volatile_local = 1234;
  int register_local = 4321;
  counter_global = 11;
  check(setenv("WF_STATE", "parent", 1) == 0, "setenv parent");
  errno = 77;
  uintptr_t sp_before = read_stack_pointer();
  uintptr_t probe_before = frame_probe();

  pid_t pid = fork();
  if (pid == 0) {
    counter_global = 99;
    set_die_routine(child_die);
    memset(heap, 0xa5, 4096);
    memset(frame_buffer, 0xcc, sizeof frame_buffer);
    volatile_local = -1;
    setenv("WF_STATE", "child", 1);
    char *child_heap = malloc(1u << 16);
    check(child_heap != NULL, "child malloc");
    memset(child_heap, 1, 1u << 16);
    errno = 3;
    _exit(register_local == 4321 ? 0 : 1);
  }
  int saved_errno = errno;
  check(pid > 0, "state pid");
  check(saved_errno == 77, "state errno preserved");
  check(read_stack_pointer() == sp_before, "state sp preserved");
  check(frame_probe() == probe_before, "state frame probe preserved");
  check(counter_global == 11, "state global preserved");
  check(die_routine == parent_die, "state die_routine preserved");
  for (int i = 0; i < 4096; i++)
    check((unsigned char)heap[i] == 0x5a, "state heap preserved");
  for (size_t i = 0; i < sizeof frame_buffer; i++)
    check((unsigned char)frame_buffer[i] == 0x33, "state frame_buffer preserved");
  check(volatile_local == 1234, "state volatile_local preserved");
  check(register_local == 4321, "state register_local preserved");
  check(strcmp(getenv("WF_STATE"), "parent") == 0, "state env preserved");
  check(reap_exit(pid) == 0, "state child exit 0");
  char *after = malloc(1u << 16);
  check(after != NULL, "parent malloc after landing");
  memset(after, 2, 1u << 16);
  free(after);
  free(heap);
  say("s2q state: ok\n");
}

// ---------- 8: child_local ----------
static volatile int opaque_values[2] = {0, 1};
__attribute__((noinline)) static int opaque_value(int index) {
  return opaque_values[index];
}

static void test_child_local(void) {
  int touched = 1;
  volatile int touched_volatile = 1;
  pid_t pid = fork();
  if (pid == 0) {
    touched = 2;
    touched_volatile = 2;
    _exit(touched + touched_volatile);
  }
  check(reap_exit(pid) == 4, "child_local first exit 4");
  check(touched_volatile == 1, "child_local volatile kept parent value");

  int accumulated = opaque_value(0);
  pid_t second = fork();
  if (second == 0) {
    for (int i = 0; i < 5; i++)
      accumulated += opaque_value(1);
    _exit(accumulated);
  }
  check(reap_exit(second) == 5, "child_local second exit 5");
  say("s2q child_local: ok\n");
}

// ---------- 9: memory.grow zeroing + restore ----------
static unsigned char *volatile grow_sink;

static void test_grow(void) {
  size_t before_pages = __builtin_wasm_memory_size(0);
  for (int round = 0; round < 2; round++) {
    size_t pages = __builtin_wasm_memory_size(0);
    pid_t pid = fork();
    if (pid == 0) {
      size_t size = (size_t)24 << 20;
      unsigned char *block = malloc(size);
      check(block != NULL, "child grow malloc");
      memset(block, 0xab, size);
      grow_sink = block;
      check(__builtin_wasm_memory_size(0) > pages, "child grew memory");
      _exit(0);
    }
    size_t now = __builtin_wasm_memory_size(0);
    check(pid > 0 && reap_exit(pid) == 0, "grow child exit 0");
    check(now > pages, "memory.size stayed grown");
    const unsigned char *extent = (const unsigned char *)(pages * 65536u);
    size_t grown_bytes = (now - pages) * 65536u;
    for (size_t i = 0; i < grown_bytes; i++)
      check(extent[i] == 0, "grown extent zeroed");
    unsigned char *big = malloc((size_t)16 << 20);
    check(big != NULL, "parent big malloc after grow");
    memset(big, 0x11, (size_t)16 << 20);
    void *small[128];
    for (int i = 0; i < 128; i++) {
      small[i] = malloc(100u + (size_t)i * 37u);
      check(small[i] != NULL, "parent small malloc after grow");
      memset(small[i], i, 100u + (size_t)i * 37u);
    }
    for (int i = 0; i < 128; i++)
      free(small[i]);
    free(big);
  }
  check(__builtin_wasm_memory_size(0) > before_pages, "memory grew");
  say("s2q grow: ok\n");
}

// ---------- negative: fork in a wrapper whose frame the child leaves ----------
__attribute__((noinline)) static pid_t wrapped_fork(void) {
  pid_t pid = fork();
  return pid;
}

static void test_wrapper_negative(void) {
  pid_t pid = wrapped_fork();
  if (pid == 0) {
    say("wrapper-child-before-exit\n");
    _exit(42);
  }
  say("UNEXPECTED wrapper landed %d\n", (int)pid);
}

int main(int argc, char **argv) {
  self_path = argv[0];
  if (argc >= 3 && strcmp(argv[1], "child-exit") == 0)
    return atoi(argv[2]);
  if (argc >= 2 && strcmp(argv[1], "wrapper") == 0) {
    test_wrapper_negative();
    return 0;
  }
  test_basic();
  test_forms();
  test_loop();
  test_exec_retry();
  test_nested();
  test_deep();
  test_state();
  test_child_local();
  test_grow();
  return 0;
}
