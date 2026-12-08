// Negative control for Waffle's opt-in C fork() profile: calling fork() inside a
// non-inlined wrapper whose stack frame the child returns from before _exit().
// Rejected statically by Layer 3 (dead try_table with no reachable throwing edge)
// and trapped dynamically as an uncaught WebAssembly.Exception if executed.
#define _POSIX_C_SOURCE 200809L
#include <unistd.h>
#include "libc-fixture.h"

__attribute__((noinline)) static pid_t wrapped_fork(void) {
  pid_t pid = fork();
  return pid;
}

int main(void) {
  pid_t pid = wrapped_fork();
  check(pid >= 0, "wrapped fork");
  if (pid == 0) {
    say("wrapper-child-before-exit\n");
    _exit(42);
  }
  say("UNEXPECTED wrapper landed %d\n", (int)pid);
  return 0;
}
