// Linked against the patched sysroot without waffle-process.o or
// waffle-locks.o: close-on-exec requests and advisory locks keep upstream
// wasi-libc's stock behaviour and import neither runtime_proc nor runtime_fs.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/file.h>
#include <string.h>
#include <sys/utsname.h>
#include <unistd.h>

int main(void) {
  // A plain link must keep both upstream answers and import only Preview 1.
  struct utsname name;
  if (uname(&name) || strcmp(name.release, "0.0.0") ||
      sysconf(_SC_NPROCESSORS_ONLN) != 1 || sysconf(_SC_NPROCESSORS_CONF) != 1)
    return 1;
  int fd = open("/fixture", O_RDONLY | O_CLOEXEC);
  printf("open: %d\n", fd >= 0);
  printf("F_GETFD: %d\n", fcntl(fd, F_GETFD));
  printf("F_SETFD: %d\n", fcntl(fd, F_SETFD, 0));
  errno = 0;
  int copy = fcntl(fd, F_DUPFD, 10);
  printf("F_DUPFD: %d %s\n", copy, errno == EINVAL ? "EINVAL" : "unexpected");
  struct flock lock = {.l_type = F_RDLCK, .l_whence = SEEK_SET};
  errno = 0;
  int locked = fcntl(fd, F_SETLK, &lock);
  printf("F_SETLK: %d %s\n", locked, errno == ENOTSUP ? "ENOTSUP" : "unexpected");
  errno = 0;
  locked = flock(fd, LOCK_SH);
  printf("flock: %d %s\n", locked, errno == ENOTSUP ? "ENOTSUP" : "unexpected");
  return 0;
}
