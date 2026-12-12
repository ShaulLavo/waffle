#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

#ifndef __wasip1__
#error "expected a Preview 1 C target"
#endif
#if defined(EXPECT_THREADS) != defined(__wasm_atomics__)
#error "wrong atomics profile"
#endif

_Static_assert(sizeof(long) == 4 && sizeof(void *) == 4, "expected ILP32");
_Static_assert(ENOENT == 44 && O_CLOEXEC != 0, "expected Waffle headers");

static int started;

__attribute__((constructor)) static void start(void) {
    char cwd[16];
    started = getcwd(cwd, sizeof cwd) && strcmp(cwd, "/work") == 0;
}

__attribute__((destructor)) static void finish(void) {
    static const char message[] = "finished\n";
    write(STDOUT_FILENO, message, sizeof message - 1);
}

int check_command(int argc, char **argv, int (*callback)(long)) {
    if (!started || argc != 3 || argv[argc] != NULL) return 1;
    if (strcmp(argv[1], "") || strcmp(argv[2], "café")) return 2;
    if (callback(-7) != 7) return 3;
    static const char message[] = "mixed command\n";
    return write(STDOUT_FILENO, message, sizeof message - 1) == sizeof message - 1 ? 0 : 4;
}
