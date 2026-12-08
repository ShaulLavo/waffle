#include <stdio.h>
#include <unistd.h>

int main(void) {
  if (access(".hook-fail", F_OK) == 0) {
    fputs("pre-commit hook rejected\n", stderr);
    return 1;
  }
  fputs("pre-commit hook passed\n", stderr);
  return 0;
}
