#ifndef WAFFLE_WASI_SHIM_H
#define WAFFLE_WASI_SHIM_H

#ifdef __wasi__
#include <sys/stat.h>

int waffle_augment_stat_mode(int dirfd, const char *path, int follow, struct stat *st);
#endif

#endif
