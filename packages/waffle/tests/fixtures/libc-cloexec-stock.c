// Linked against the patched sysroot without waffle-process.o: close-on-exec
// requests keep upstream wasi-libc's stock behaviour and import no runtime_proc.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>

int main(void) {
  int fd = open("/fixture", O_RDONLY | O_CLOEXEC);
  printf("open: %d\n", fd >= 0);
  printf("F_GETFD: %d\n", fcntl(fd, F_GETFD));
  printf("F_SETFD: %d\n", fcntl(fd, F_SETFD, 0));
  errno = 0;
  int copy = fcntl(fd, F_DUPFD, 10);
  printf("F_DUPFD: %d %s\n", copy, errno == EINVAL ? "EINVAL" : "unexpected");
  return 0;
}
