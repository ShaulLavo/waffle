#include <ctype.h>
#include <stdio.h>

int main(int argc, char **argv) {
  if (argc < 2) {
    fputs("textconv-fixture: missing file argument\n", stderr);
    return 2;
  }
  FILE *fp = fopen(argv[1], "rb");
  if (!fp) {
    perror(argv[1]);
    return 1;
  }
  fputs("TEXTCONV:", stdout);
  int ch;
  while ((ch = fgetc(fp)) != EOF) {
    fputc(toupper(ch), stdout);
  }
  fclose(fp);
  return 0;
}
