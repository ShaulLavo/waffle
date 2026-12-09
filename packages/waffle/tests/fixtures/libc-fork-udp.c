// A fork() child inherits a bound UDP socket: it takes a datagram queued before
// the fork, and its sends carry the inherited port as their source.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

static void fail(const char *msg, int line) {
  fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", line, msg, errno);
  fflush(stderr);
  _exit(2);
}

#define CHECK(cond) do { if (!(cond)) fail(#cond, __LINE__); } while (0)

static struct sockaddr_in loopback(in_port_t port) {
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof sin);
  sin.sin_family = AF_INET;
  sin.sin_port = port;
  sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return sin;
}

static int bound(void) {
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(fd >= 0);
  struct sockaddr_in sin = loopback(0);
  CHECK(bind(fd, (struct sockaddr *)&sin, sizeof sin) == 0);
  return fd;
}

static in_port_t port_of(int fd) {
  struct sockaddr_in sin;
  socklen_t len = sizeof sin;
  CHECK(getsockname(fd, (struct sockaddr *)&sin, &len) == 0);
  return sin.sin_port;
}

int main(void) {
  int inherited = bound();
  int parent = bound();
  struct sockaddr_in to_inherited = loopback(port_of(inherited));
  CHECK(sendto(parent, "before fork", 11, 0, (struct sockaddr *)&to_inherited,
               sizeof to_inherited) == 11);
  pid_t child = fork();
  if (child == 0) {
    char buf[32];
    if (recv(inherited, buf, sizeof buf, 0) != 11 || memcmp(buf, "before fork", 11) != 0)
      _exit(3);
    struct sockaddr_in to_parent = loopback(port_of(parent));
    if (sendto(inherited, "from child", 10, 0, (struct sockaddr *)&to_parent,
               sizeof to_parent) != 10)
      _exit(4);
    _exit(0);
  }
  CHECK(child > 0);
  char buf[32];
  struct sockaddr_in from;
  socklen_t from_len = sizeof from;
  CHECK(recvfrom(parent, buf, sizeof buf, 0, (struct sockaddr *)&from, &from_len) == 10);
  CHECK(memcmp(buf, "from child", 10) == 0);
  CHECK(from.sin_port == port_of(inherited));
  int status = 0;
  CHECK(waitpid(child, &status, 0) == child);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  // The parent's descriptor still names the same bound socket.
  CHECK(port_of(inherited) == to_inherited.sin_port);
  printf("fork-udp: ok\n");
  return 0;
}
