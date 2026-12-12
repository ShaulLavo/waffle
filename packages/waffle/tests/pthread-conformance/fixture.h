#include <pthread.h>
#include <stdatomic.h>
#include <string.h>
#include "../fixtures/libc-fixture.h"

#define REQUIRE(expr) check((expr), #expr)

static pthread_t start(void *(*entry)(void *), void *arg) {
  pthread_t thread;
  REQUIRE(pthread_create(&thread, NULL, entry, arg) == 0);
  return thread;
}

static void *join(pthread_t thread) {
  void *result = NULL;
  REQUIRE(pthread_join(thread, &result) == 0);
  return result;
}
