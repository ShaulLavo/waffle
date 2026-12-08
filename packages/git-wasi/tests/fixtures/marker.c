#include <stdio.h>

int main(int argc, char **argv) {
  fputs("marker-fixture", stdout);
  for (int i = 1; i < argc; i++) {
    fputc(' ', stdout);
    fputs(argv[i], stdout);
  }
  fputc('\n', stdout);
  return 0;
}
