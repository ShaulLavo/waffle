#include "fixture.h"
#include <semaphore.h>
#include <time.h>

static pthread_mutex_t mutex;
static pthread_rwlock_t rw = PTHREAD_RWLOCK_INITIALIZER;
static sem_t ready;

static void *contend(void *unused) {
  REQUIRE(pthread_mutex_trylock(&mutex) == EBUSY);
  REQUIRE(pthread_rwlock_tryrdlock(&rw) == 0);
  REQUIRE(pthread_rwlock_unlock(&rw) == 0);
  REQUIRE(pthread_rwlock_trywrlock(&rw) == EBUSY);
  REQUIRE(sem_post(&ready) == 0);
  REQUIRE(pthread_mutex_lock(&mutex) == 0);
  REQUIRE(pthread_mutex_unlock(&mutex) == 0);
  REQUIRE(pthread_rwlock_wrlock(&rw) == 0);
  REQUIRE(pthread_rwlock_unlock(&rw) == 0);
  return unused;
}

static void locks(void) {
  pthread_mutexattr_t attr;
  REQUIRE(pthread_mutexattr_init(&attr) == 0);
  REQUIRE(sem_init(&ready, 0, 0) == 0);
  const int kinds[] = {PTHREAD_MUTEX_NORMAL, PTHREAD_MUTEX_RECURSIVE, PTHREAD_MUTEX_ERRORCHECK};
  for (size_t i = 0; i < sizeof kinds / sizeof kinds[0]; i++) {
    REQUIRE(pthread_mutexattr_settype(&attr, kinds[i]) == 0);
    REQUIRE(pthread_mutex_init(&mutex, &attr) == 0);
    REQUIRE(pthread_mutex_trylock(&mutex) == 0);
    if (kinds[i] == PTHREAD_MUTEX_RECURSIVE) {
      REQUIRE(pthread_mutex_lock(&mutex) == 0);
      REQUIRE(pthread_mutex_unlock(&mutex) == 0);
    }
    if (kinds[i] == PTHREAD_MUTEX_ERRORCHECK)
      REQUIRE(pthread_mutex_lock(&mutex) == EDEADLK);
    REQUIRE(pthread_rwlock_rdlock(&rw) == 0);
    pthread_t other = start(contend, NULL);
    REQUIRE(sem_wait(&ready) == 0);
    REQUIRE(pthread_rwlock_unlock(&rw) == 0);
    REQUIRE(pthread_mutex_unlock(&mutex) == 0);
    join(other);
    REQUIRE(pthread_mutex_destroy(&mutex) == 0);
  }
  REQUIRE(sem_destroy(&ready) == 0);
  REQUIRE(pthread_rwlock_destroy(&rw) == 0);
  REQUIRE(pthread_mutexattr_destroy(&attr) == 0);
  say("normal recursive errorcheck rwlock\n");
}

enum { participants = 3, increments = 10000 };
static pthread_cond_t available = PTHREAD_COND_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int waiting, tokens, consumed;

static void *consume(void *unused) {
  struct timespec deadline;
  REQUIRE(clock_gettime(CLOCK_REALTIME, &deadline) == 0);
  deadline.tv_sec += 3600;
  REQUIRE(pthread_mutex_lock(&mutex) == 0);
  waiting++;
  REQUIRE(pthread_cond_signal(&changed) == 0);
  while (!tokens)
    REQUIRE(pthread_cond_timedwait(&available, &mutex, &deadline) == 0);
  tokens--;
  consumed++;
  REQUIRE(pthread_cond_signal(&changed) == 0);
  REQUIRE(pthread_mutex_unlock(&mutex) == 0);
  return unused;
}

static void conditions(void) {
  pthread_t threads[participants];
  REQUIRE(pthread_mutex_init(&mutex, NULL) == 0);
  for (int i = 0; i < participants; i++) threads[i] = start(consume, NULL);
  REQUIRE(pthread_mutex_lock(&mutex) == 0);
  while (waiting != participants) REQUIRE(pthread_cond_wait(&changed, &mutex) == 0);
  tokens = 1;
  REQUIRE(pthread_cond_signal(&available) == 0);
  while (!consumed) REQUIRE(pthread_cond_wait(&changed, &mutex) == 0);
  REQUIRE(consumed == 1);
  tokens = participants - 1;
  REQUIRE(pthread_cond_broadcast(&available) == 0);
  REQUIRE(pthread_mutex_unlock(&mutex) == 0);
  for (int i = 0; i < participants; i++) join(threads[i]);
  REQUIRE(consumed == participants && tokens == 0);
  say("signal 1 broadcast %d\n", consumed - 1);
}

static pthread_barrier_t barrier;
static pthread_once_t once = PTHREAD_ONCE_INIT;
static pthread_key_t key;
static __thread volatile int local = 7;
static atomic_int calls, serial, counter, destructors;

static void initialize(void) { calls++; }

static void destroy(void *arg) {
  REQUIRE(*(int *)arg == local);
  destructors++;
}

static void rendezvous(void) {
  int result = pthread_barrier_wait(&barrier);
  REQUIRE(result == 0 || result == PTHREAD_BARRIER_SERIAL_THREAD);
  if (result == PTHREAD_BARRIER_SERIAL_THREAD) serial++;
}

static void *count(void *arg) {
  REQUIRE(local == 7 && pthread_getspecific(key) == NULL);
  local = *(int *)arg;
  REQUIRE(pthread_setspecific(key, arg) == 0);
  rendezvous();
  REQUIRE(pthread_once(&once, initialize) == 0 && calls == 1);
  for (int i = 0; i < increments; i++) atomic_fetch_add(&counter, 1);
  rendezvous();
  REQUIRE(counter == participants * increments);
  REQUIRE(local == *(int *)arg);
  return pthread_getspecific(key);
}

static void storage(void) {
  int ids[participants];
  pthread_t threads[participants];
  local = 99;
  REQUIRE(pthread_key_create(&key, destroy) == 0);
  REQUIRE(pthread_barrier_init(&barrier, NULL, participants) == 0);
  for (int i = 0; i < participants; i++) {
    ids[i] = i + 1;
    threads[i] = start(count, &ids[i]);
  }
  for (int i = 0; i < participants; i++) REQUIRE(join(threads[i]) == &ids[i]);
  REQUIRE(local == 99 && pthread_getspecific(key) == NULL);
  REQUIRE(destructors == participants && serial == 2);
  REQUIRE(pthread_key_delete(key) == 0);
  REQUIRE(pthread_barrier_destroy(&barrier) == 0);
  say("once %d serial %d count %d destructors %d\n", calls, serial, counter, destructors);
}

static sem_t done;

static void *detached(void *unused) {
  REQUIRE(sem_wait(&ready) == 0);
  REQUIRE(sem_post(&done) == 0);
  return unused;
}

static void detach(void) {
  REQUIRE(sem_init(&ready, 0, 0) == 0);
  REQUIRE(sem_init(&done, 0, 0) == 0);
  pthread_t thread = start(detached, NULL);
  REQUIRE(pthread_detach(thread) == 0);
  REQUIRE(sem_trywait(&done) == -1 && errno == EAGAIN);
  REQUIRE(sem_post(&ready) == 0);
  REQUIRE(sem_wait(&done) == 0);
  say("detached handoff\n");
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  if (!strcmp(argv[1], "locks")) locks();
  else if (!strcmp(argv[1], "conditions")) conditions();
  else if (!strcmp(argv[1], "storage")) storage();
  else if (!strcmp(argv[1], "detach")) detach();
  else return 2;
  return 0;
}
