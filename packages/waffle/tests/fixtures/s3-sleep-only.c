#include <time.h>

int main(void) {
  struct timespec req = {0, 1000000};
  return nanosleep(&req, NULL) == 0 ? 0 : 1;
}
