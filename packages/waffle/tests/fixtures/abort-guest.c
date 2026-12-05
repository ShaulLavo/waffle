// Calls abort() and nothing from <signal.h>. Linked against Waffle's libc, abort's weak
// __waffle_abort hook stays unresolved, so abort is a trap and the guest imports nothing from
// runtime_proc: it still runs on a stock WASI host.
#include <stdlib.h>

int main(void) { abort(); }
