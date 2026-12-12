#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

extern void rust_pthread(int *error);

static void *start(void *arg) {
    errno = EACCES;
    rust_pthread(&errno);
    if (errno != EBADF) abort();
    return arg;
}

int run_pthread(void) {
    pthread_t thread;
    int error = pthread_create(&thread, NULL, start, NULL);
    if (error) return error;
    return pthread_join(thread, NULL);
}

size_t thread_stack(void **base) {
    pthread_attr_t attr;
    size_t size;
    if (pthread_getattr_np(pthread_self(), &attr)) abort();
    if (pthread_attr_getstack(&attr, base, &size)) abort();
    if (pthread_attr_destroy(&attr)) abort();
    return size;
}
