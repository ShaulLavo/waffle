#ifdef __wasi__

#include "waffle_wasi_shim.h"

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <wasi/libc-find-relpath.h>

__attribute__((import_module("runtime_fs"), import_name("path_permissions_get")))
extern uint32_t waffle_runtime_fs_path_permissions_get(
    uint32_t dirfd,
    const char *path_ptr,
    uint32_t path_len,
    uint32_t flags,
    uint32_t *out_ptr);

__attribute__((import_module("runtime_fs"), import_name("path_filestat_set_mode")))
extern uint32_t waffle_runtime_fs_path_filestat_set_mode(
    uint32_t dirfd,
    const char *path_ptr,
    uint32_t path_len,
    uint32_t lookupflags,
    uint32_t mode);

__attribute__((import_module("runtime_fs"), import_name("fd_filestat_set_mode")))
extern uint32_t waffle_runtime_fs_fd_filestat_set_mode(
    uint32_t fd,
    uint32_t mode);

static int waffle_resolve_relpath(
    int dirfd,
    const char *path,
    uint32_t *out_dirfd,
    const char **out_relpath,
    char **out_heap)
{
    if (path == NULL || path[0] == '\0') {
        errno = ENOENT;
        return -1;
    }

    if (dirfd != AT_FDCWD && path[0] != '/') {
        *out_dirfd = (uint32_t)dirfd;
        *out_relpath = path;
        *out_heap = NULL;
        return 0;
    }

    const char *abs_prefix = NULL;
    size_t cap = strlen(path) + 256;
    if (cap < 256) cap = 256;

    for (;;) {
        char *buf = (char *)malloc(cap);
        if (buf == NULL) {
            errno = ENOMEM;
            return -1;
        }
        char *rel = buf;
        int resolved_fd = __wasilibc_find_relpath(path, &abs_prefix, &rel, cap);
        if (resolved_fd >= 0) {
            *out_dirfd = (uint32_t)resolved_fd;
            *out_relpath = rel;
            *out_heap = buf;
            return 0;
        }
        int saved_errno = errno;
        free(buf);
        if (saved_errno != ERANGE || cap >= (1u << 20)) {
            errno = saved_errno;
            return -1;
        }
        cap *= 2;
    }
}

int waffle_augment_stat_mode(int dirfd, const char *path, int follow, struct stat *st)
{
    uint32_t wasi_dirfd = 0;
    const char *relpath = NULL;
    char *heap = NULL;
    if (waffle_resolve_relpath(dirfd, path, &wasi_dirfd, &relpath, &heap) != 0) {
        return -1;
    }

    uint32_t out[4] = {0, 0, 0, 0};
    uint32_t err = waffle_runtime_fs_path_permissions_get(
        wasi_dirfd,
        relpath,
        (uint32_t)strlen(relpath),
        follow ? 1u : 0u,
        out);
    free(heap);
    if (err != 0) {
        errno = (int)err;
        return -1;
    }

    st->st_mode = (st->st_mode & S_IFMT) | (mode_t)(out[0] & out[1] & 07777u);
    return 0;
}

int __wrap_fchmod(int fd, mode_t mode)
{
    uint32_t err = waffle_runtime_fs_fd_filestat_set_mode((uint32_t)fd, (uint32_t)(mode & 07777u));
    if (err != 0) {
        errno = (int)err;
        return -1;
    }
    return 0;
}

int __wrap_fchmodat(int dirfd, const char *path, mode_t mode, int flags)
{
    if ((flags & ~AT_SYMLINK_NOFOLLOW) != 0) {
        errno = EINVAL;
        return -1;
    }

    uint32_t wasi_dirfd = 0;
    const char *relpath = NULL;
    char *heap = NULL;
    if (waffle_resolve_relpath(dirfd, path, &wasi_dirfd, &relpath, &heap) != 0) {
        return -1;
    }

    uint32_t lookupflags = (flags & AT_SYMLINK_NOFOLLOW) ? 0u : 1u;
    uint32_t err = waffle_runtime_fs_path_filestat_set_mode(
        wasi_dirfd,
        relpath,
        (uint32_t)strlen(relpath),
        lookupflags,
        (uint32_t)(mode & 07777u));
    free(heap);
    if (err != 0) {
        errno = (int)err;
        return -1;
    }
    return 0;
}

int __wrap_chmod(const char *path, mode_t mode)
{
    return __wrap_fchmodat(AT_FDCWD, path, mode, 0);
}

#endif
