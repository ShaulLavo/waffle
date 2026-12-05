// Output helpers shared by the native-compared libc fixtures. Each line goes
// straight to fd 1 so output from parents and children interleaves in order.
#ifndef WAFFLE_LIBC_FIXTURE_H
#define WAFFLE_LIBC_FIXTURE_H

#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void say(const char *format, ...) {
  char line[512];
  va_list args;
  va_start(args, format);
  int length = vsnprintf(line, sizeof line, format, args);
  va_end(args);
  if (length > 0 && write(1, line, (size_t)length) != length)
    _exit(90);
}

static void check(int ok, const char *what) {
  if (ok)
    return;
  say("FAILED %s (errno %d)\n", what, errno);
  exit(1);
}

#endif
