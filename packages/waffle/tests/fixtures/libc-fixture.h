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

#endif
