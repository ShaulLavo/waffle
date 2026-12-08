#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>

#define CHECK(cond)                                                            \
  do {                                                                         \
    if (!(cond)) {                                                             \
      fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", __LINE__, #cond,        \
              errno);                                                          \
      return 1;                                                                \
    }                                                                          \
  } while (0)

int main(void) {
  int sv[2] = {-1, -1};
  struct sockaddr_un sun;
  memset(&sun, 0, sizeof(sun));
  sun.sun_family = AF_UNIX;
  socklen_t len = sizeof(sun);
  int opt = 1;
  char buf[8] = {0};

  errno = 0;
  CHECK(socket(AF_INET, SOCK_STREAM, 0) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(bind(3, (struct sockaddr *)&sun, sizeof(sun)) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(listen(3, 4) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(connect(3, (struct sockaddr *)&sun, sizeof(sun)) == -1 &&
        errno == ENOSYS);
  errno = 0;
  CHECK(getsockname(3, (struct sockaddr *)&sun, &len) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(getpeername(3, (struct sockaddr *)&sun, &len) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(setsockopt(3, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt)) == -1 &&
        errno == ENOSYS);
  errno = 0;
  CHECK(sendto(3, buf, 1, 0, NULL, 0) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(recvfrom(3, buf, 1, 0, NULL, NULL) == -1 && errno == ENOSYS);

  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  errno = 0;
  CHECK(sendmsg(3, &msg, 0) == -1 && errno == ENOSYS);
  errno = 0;
  CHECK(recvmsg(3, &msg, 0) == -1 && errno == ENOSYS);

  char ctrl[16] = {0};
  msg.msg_control = ctrl;
  msg.msg_controllen = sizeof(ctrl);
  errno = 0;
  CHECK(sendmsg(3, &msg, 0) == -1 && errno == EOPNOTSUPP);
  errno = 0;
  CHECK(recvmsg(3, &msg, 0) == -1 && errno == EOPNOTSUPP);

  puts("libc-sockets-stock: ok");
  return 0;
}
