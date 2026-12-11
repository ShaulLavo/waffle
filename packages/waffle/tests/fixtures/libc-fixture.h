// Output helpers shared by the native-compared libc fixtures. Each line goes
// straight to fd 1 so output from parents and children interleaves in order.
#ifndef WAFFLE_LIBC_FIXTURE_H
#define WAFFLE_LIBC_FIXTURE_H

#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#ifndef WAFFLE_LIBC_FIXTURE_ON_EINTR
#define WAFFLE_LIBC_FIXTURE_ON_EINTR() ((void)0)
#endif

// Writes all of the formatted line. A handled signal can interrupt a write
// before it copies anything, so EINTR retries, as portable writers must.
static void say(const char *format, ...) {
  char line[512];
  va_list args;
  va_start(args, format);
  int length = vsnprintf(line, sizeof line, format, args);
  va_end(args);
  if (length < 0 || length >= (int)sizeof line)
    _exit(91);
  int written = 0;
  while (written < length) {
    ssize_t result = write(1, line + written, (size_t)(length - written));
    if (result < 0 && errno == EINTR) {
      WAFFLE_LIBC_FIXTURE_ON_EINTR();
      continue;
    }
    if (result <= 0)
      _exit(90);
    written += (int)result;
  }
}

static void check(int ok, const char *what) {
  if (ok)
    return;
  say("FAILED %s (errno %d)\n", what, errno);
  exit(1);
}

#ifdef __wasi__
// Check the new image after spawn, exec and fork-exec. The first host call
// after direct Wasm growth must expose the new page count to procfs.
static inline void check_image_growth(void) {
  size_t before = __builtin_wasm_memory_size(0);
  check(__builtin_wasm_memory_grow(0, 1) == before, "grow successor memory");
  FILE *f = fopen("/proc/self/statm", "r");
  check(f != NULL, "open successor statm");
  size_t pages = 0, resident = 0;
  check(fscanf(f, "%zu %zu", &pages, &resident) == 2, "read successor statm");
  check(pages > before && resident == pages &&
            pages == __builtin_wasm_memory_size(0), "successor pages");
  check(fclose(f) == 0, "close successor statm");
}
#endif

#endif
