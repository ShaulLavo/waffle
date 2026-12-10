// External UDP through the datagram egress of the process's record. The test page maps
// 198.51.100.7 to its own peers: an echo service on port 7000 (which answers "burst" with
// sixteen 1000-byte datagrams), a control service on 7001 that answers "ready" once all of a
// burst reached the kernel, and a probe on 7002 that answers once the first association closed.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

enum {
  ECHO_PORT = 7000,
  CONTROL_PORT = 7001,
  PROBE_PORT = 7002,
  BURST = 16,
  BURST_BYTES = 1000,
  /* A record's receive charge: its payload plus a 24-byte header. */
  BURST_CHARGE = BURST_BYTES + 24,
  /* Committed datagrams a socket holds for its carrier. */
  EGRESS_RECORDS = 64,
  WAIT_MS = 30000,
};

static void fail(const char *msg, int line) {
  fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", line, msg, errno);
  fflush(stderr);
  _exit(2);
}

#define CHECK(cond)                                                            \
  do {                                                                         \
    if (!(cond))                                                               \
      fail(#cond, __LINE__);                                                   \
  } while (0)

static struct sockaddr_in peer(int port) {
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof sin);
  sin.sin_family = AF_INET;
  sin.sin_port = htons(port);
  CHECK(inet_pton(AF_INET, "198.51.100.7", &sin.sin_addr) == 1);
  return sin;
}

static void send_to(int fd, int port, const char *text) {
  struct sockaddr_in to = peer(port);
  size_t len = strlen(text);
  CHECK(sendto(fd, text, len, 0, (struct sockaddr *)&to, sizeof to) == (ssize_t)len);
}

/* Receive one datagram and check its text and that it came from the peer's `port`. */
static void expect_from(int fd, int port, const char *text) {
  char buf[64];
  struct sockaddr_in from;
  socklen_t from_len = sizeof from;
  ssize_t n = recvfrom(fd, buf, sizeof buf, 0, (struct sockaddr *)&from, &from_len);
  CHECK(n == (ssize_t)strlen(text) && memcmp(buf, text, (size_t)n) == 0);
  struct sockaddr_in want = peer(port);
  CHECK(from_len == sizeof from && from.sin_family == AF_INET);
  CHECK(from.sin_port == want.sin_port && from.sin_addr.s_addr == want.sin_addr.s_addr);
}

static int udp_socket(int flags) {
  int fd = socket(AF_INET, SOCK_DGRAM | flags, 0);
  CHECK(fd >= 0);
  return fd;
}

static void connect_peer(int fd, int port) {
  struct sockaddr_in to = peer(port);
  CHECK(connect(fd, (struct sockaddr *)&to, sizeof to) == 0);
}

static void wait_ready(int fd, short events) {
  struct pollfd entry = {.fd = fd, .events = events};
  CHECK(poll(&entry, 1, WAIT_MS) == 1 && (entry.revents & events) != 0);
}

/* sendto and recvfrom with the source, then connect: getsockname keeps the wildcard. */
static int run_echo(int keep) {
  int fd = udp_socket(0);
  send_to(fd, ECHO_PORT, "ping");
  expect_from(fd, ECHO_PORT, "ping");
  connect_peer(fd, ECHO_PORT);
  struct sockaddr_in local;
  socklen_t local_len = sizeof local;
  CHECK(getsockname(fd, (struct sockaddr *)&local, &local_len) == 0);
  CHECK(local.sin_addr.s_addr == htonl(INADDR_ANY) && local.sin_port != 0);
  CHECK(send(fd, "pong", 4, 0) == 4);
  expect_from(fd, ECHO_PORT, "pong");
  if (!keep)
    CHECK(close(fd) == 0);
  puts(keep ? "leave: ok" : "echo: ok");
  return 0;
}

static int run_nonblock(void) {
  int fd = udp_socket(SOCK_NONBLOCK);
  connect_peer(fd, ECHO_PORT);
  char byte = 0;
  errno = 0;
  CHECK(recv(fd, &byte, 1, 0) == -1 && errno == EAGAIN);
  CHECK(send(fd, "a", 1, 0) == 1);
  wait_ready(fd, POLLIN);
  CHECK(recv(fd, &byte, 1, 0) == 1 && byte == 'a');
  errno = 0;
  CHECK(recv(fd, &byte, 1, 0) == -1 && errno == EAGAIN);
  CHECK(close(fd) == 0);
  puts("nonblock: ok");
  return 0;
}

/*
 * The page holds the carrier closed: sends commit until the record bound, then EAGAIN and no
 * POLLOUT. Once the page opens the carrier, every committed datagram leaves in order.
 */
static int run_commit(void) {
  int fd = udp_socket(SOCK_NONBLOCK);
  connect_peer(fd, ECHO_PORT);
  char text[16];
  for (int i = 0; i < EGRESS_RECORDS; i++) {
    int len = snprintf(text, sizeof text, "%d", i);
    CHECK(send(fd, text, (size_t)len, 0) == len);
  }
  errno = 0;
  CHECK(send(fd, "x", 1, 0) == -1 && errno == EAGAIN);
  struct pollfd entry = {.fd = fd, .events = POLLOUT};
  CHECK(poll(&entry, 1, 0) == 0);
  puts("full");
  fflush(stdout);
  wait_ready(fd, POLLOUT);
  for (int i = 0; i < EGRESS_RECORDS; i++) {
    char buf[16];
    wait_ready(fd, POLLIN);
    int len = snprintf(text, sizeof text, "%d", i);
    CHECK(recv(fd, buf, sizeof buf, 0) == len && memcmp(buf, text, (size_t)len) == 0);
  }
  CHECK(close(fd) == 0);
  puts("commit: ok");
  return 0;
}

/* A burst larger than the receive buffer keeps whole records only and drops the rest. */
static int run_drop(void) {
  int fd = udp_socket(0);
  int rcvbuf = 4096;
  CHECK(setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvbuf, sizeof rcvbuf) == 0);
  socklen_t optlen = sizeof rcvbuf;
  CHECK(getsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvbuf, &optlen) == 0);
  send_to(fd, ECHO_PORT, "burst");
  int control = udp_socket(0);
  send_to(control, CONTROL_PORT, "ready?");
  expect_from(control, CONTROL_PORT, "ready");
  int kept = 0;
  char buf[BURST_BYTES + 1];
  for (;;) {
    ssize_t n = recv(fd, buf, sizeof buf, MSG_DONTWAIT);
    if (n < 0)
      break;
    CHECK(n == BURST_BYTES && buf[0] == 'b' && buf[BURST_BYTES - 1] == 'b');
    kept++;
  }
  CHECK(errno == EAGAIN);
  CHECK(kept == rcvbuf / BURST_CHARGE && kept < BURST);
  printf("drop: kept %d of %d\n", kept, BURST);
  return 0;
}

static void spawn_wait(char **argv) {
  pid_t child = -1;
  CHECK(posix_spawn(&child, argv[0], NULL, NULL, argv, environ) == 0);
  int status = 0;
  CHECK(waitpid(child, &status, 0) == child);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

/*
 * The association opens with this process's record. A child holding the same record sends on
 * the inherited socket; a child holding another record gets EACCES there.
 */
static int run_bound(const char *same, const char *other) {
  int fd = udp_socket(0);
  send_to(fd, ECHO_PORT, "parent");
  expect_from(fd, ECHO_PORT, "parent");
  char fd_arg[16];
  snprintf(fd_arg, sizeof fd_arg, "%d", fd);
  char *same_argv[] = {(char *)same, (char *)"use", fd_arg, (char *)"ok", NULL};
  spawn_wait(same_argv);
  char *other_argv[] = {(char *)other, (char *)"use", fd_arg, (char *)"eacces", NULL};
  spawn_wait(other_argv);
  send_to(fd, ECHO_PORT, "again");
  expect_from(fd, ECHO_PORT, "again");
  CHECK(close(fd) == 0);
  puts("bound: ok");
  return 0;
}

static int run_use(int fd, const char *expect) {
  if (strcmp(expect, "ok") == 0) {
    send_to(fd, ECHO_PORT, "child");
    expect_from(fd, ECHO_PORT, "child");
    puts("use: ok");
    return 0;
  }
  struct sockaddr_in to = peer(ECHO_PORT);
  errno = 0;
  CHECK(sendto(fd, "child", 5, 0, (struct sockaddr *)&to, sizeof to) == -1 && errno == EACCES);
  /* The child's own socket opens an association with the child's record. */
  int own = udp_socket(0);
  send_to(own, ECHO_PORT, "own");
  expect_from(own, ECHO_PORT, "own");
  puts("use: eacces, own ok");
  return 0;
}

/* Closing the last descriptor releases the association; the probe answers once it closed. */
static int run_release(void) {
  int fd = udp_socket(0);
  send_to(fd, ECHO_PORT, "first");
  expect_from(fd, ECHO_PORT, "first");
  CHECK(close(fd) == 0);
  int probe = udp_socket(0);
  send_to(probe, PROBE_PORT, "released?");
  expect_from(probe, PROBE_PORT, "released");
  puts("release: ok");
  return 0;
}

int main(int argc, char **argv) {
  const char *mode = argc >= 2 ? argv[1] : "";
  if (argc == 2 && strcmp(mode, "echo") == 0)
    return run_echo(0);
  if (argc == 2 && strcmp(mode, "leave") == 0)
    return run_echo(1);
  if (argc == 2 && strcmp(mode, "nonblock") == 0)
    return run_nonblock();
  if (argc == 2 && strcmp(mode, "commit") == 0)
    return run_commit();
  if (argc == 2 && strcmp(mode, "drop") == 0)
    return run_drop();
  if (argc == 4 && strcmp(mode, "bound") == 0)
    return run_bound(argv[2], argv[3]);
  if (argc == 4 && strcmp(mode, "use") == 0)
    return run_use(atoi(argv[2]), argv[3]);
  if (argc == 2 && strcmp(mode, "release") == 0)
    return run_release();
  fprintf(stderr, "usage: %s echo|leave|nonblock|commit|drop|release|bound SAME OTHER\n", argv[0]);
  return 64;
}
