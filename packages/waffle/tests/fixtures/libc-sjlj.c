// setjmp/longjmp across real call frames. test:libc compiles this as one
// -flto object and links it with the shared recipe's link flags, so the
// longjmp code is generated at link time.
#include <setjmp.h>

#include "libc-fixture.h"

static jmp_buf outer;
static jmp_buf inner;

static int frames = 0;

static void unwind(jmp_buf target, int value, int depth);
// Called through a volatile pointer so each level stays a real call frame.
static void (*volatile descend)(jmp_buf, int, int) = unwind;

// Recurses `depth` frames, then jumps out of all of them at once.
static void unwind(jmp_buf target, int value, int depth) {
  frames++;
  if (depth == 0)
    longjmp(target, value);
  descend(target, value, depth - 1);
  frames--;
}

int main(void) {
  static int rounds = 0;
  int value = setjmp(outer);
  rounds++;
  say("outer setjmp: %d (round %d)\n", value, rounds);
  if (value == 0)
    unwind(outer, 42, 8);
  if (value == 42)
    unwind(outer, 0, 1);
  check(value == 1 && rounds == 3, "longjmp(env, 0) returns 1");
  say("frames left: %d\n", frames);
  int nested = setjmp(inner);
  say("inner setjmp: %d\n", nested);
  if (nested == 0)
    unwind(inner, 7, 3);
  return 0;
}
