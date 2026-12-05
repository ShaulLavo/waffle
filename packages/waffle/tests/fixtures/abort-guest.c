// Calls abort() and nothing from <signal.h>. Linked as a Waffle command, with the shared
// command-cwd startup object, abort ends the process with SIGABRT. Linked against Waffle's libc
// without it, abort's weak __waffle_abort hook stays unresolved, so abort is a trap and the guest
// imports nothing from runtime_proc: it still runs on a stock WASI host.
#include <stdlib.h>

int main(void) { abort(); }
