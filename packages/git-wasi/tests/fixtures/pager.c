#include <stdio.h>
#include <stdlib.h>

int main(void) {
  const char *marker_path = getenv("PAGER_MARKER_PATH");
  FILE *marker = marker_path ? fopen(marker_path, "wb") : NULL;
  if (marker) {
    fputs("PAGER-ACTIVE\n", marker);
  }
  char buf[4096];
  size_t n;
  while ((n = fread(buf, 1, sizeof buf, stdin)) > 0) {
    if (marker) {
      fwrite(buf, 1, n, marker);
    }
    fwrite(buf, 1, n, stdout);
  }
  if (marker) {
    fclose(marker);
  }
  fflush(stdout);
  return 0;
}
