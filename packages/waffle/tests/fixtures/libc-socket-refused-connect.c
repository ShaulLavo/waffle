// Connects to a loopback port nothing listens on, printing each call's result and the socket's
// poll state. Linux's connect sends a SYN and returns, and the reset arrives after it: a
// nonblocking connect returns EINPROGRESS and leaves ECONNREFUSED in SO_ERROR with both directions
// shut, until the next connect reports the failure (__inet_stream_connect). A blocking connect
// takes the refusal back and leaves the socket as if it never connected (tcp_disconnect). Built
// natively and as a Waffle command; both must print fixtures/libc-socket-refused-connect.expected.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

// A cap that only bounds a hang: the reset to a loopback SYN arrives at once.
#define HANG_MS 5000

static void fail(const char *what) {
  printf("FAIL %s: %s\n", what, strerror(errno));
  exit(1);
}

static const char *errno_name(int error) {
  switch (error) {
  case EINPROGRESS:
    return "EINPROGRESS";
  case ECONNREFUSED:
    return "ECONNREFUSED";
  case ECONNABORTED:
    return "ECONNABORTED";
  case ENOTCONN:
    return "ENOTCONN";
  case EINVAL:
    return "EINVAL";
  default:
    return strerror(error);
  }
}

static void result_line(const char *label, long result) {
  if (result < 0) printf("%s -1 %s\n", label, errno_name(errno));
  else printf("%s %ld\n", label, result);
}

static struct sockaddr_in closed_port(void) {
  struct sockaddr_in address = {.sin_family = AF_INET};
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) fail("socket");
  socklen_t length = sizeof address;
  if (bind(fd, (struct sockaddr *)&address, sizeof address) != 0) fail("bind");
  if (listen(fd, 1) != 0) fail("listen");
  if (getsockname(fd, (struct sockaddr *)&address, &length) != 0) fail("getsockname");
  close(fd);
  return address;
}

static int tcp_socket(int flags) {
  int fd = socket(AF_INET, SOCK_STREAM | flags, 0);
  if (fd < 0) fail("socket");
  return fd;
}

static void connect_line(const char *label, int fd, const struct sockaddr_in *address) {
  result_line(label, connect(fd, (const struct sockaddr *)address, sizeof *address));
}

static void recv_line(const char *label, int fd) {
  char byte;
  result_line(label, recv(fd, &byte, 1, MSG_DONTWAIT));
}

static void poll_line(const char *label, int fd, short events, int timeout_ms) {
  struct pollfd entry = {.fd = fd, .events = events};
  if (poll(&entry, 1, timeout_ms) < 0) fail("poll");
  char names[24] = "";
  if (entry.revents & POLLIN) strcat(names, "|IN");
  if (entry.revents & POLLOUT) strcat(names, "|OUT");
  if (entry.revents & POLLERR) strcat(names, "|ERR");
  if (entry.revents & POLLHUP) strcat(names, "|HUP");
  printf("%s %s\n", label, entry.revents == 0 ? "none" : names + 1);
}

static void so_error_line(const char *label, int fd) {
  int error = 0;
  socklen_t length = sizeof error;
  if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) != 0) fail("SO_ERROR");
  printf("%s %s\n", label, error == 0 ? "0" : errno_name(error));
}

// SO_ERROR takes the refusal; the socket stays shut both ways until the next connect.
static void nonblocking_rows(const struct sockaddr_in *address) {
  int fd = tcp_socket(SOCK_NONBLOCK);
  connect_line("nb-connect", fd, address);
  poll_line("nb-poll-out", fd, POLLOUT, HANG_MS);
  poll_line("nb-poll-in", fd, POLLIN, 0);
  so_error_line("nb-so-error", fd);
  so_error_line("nb-so-error-again", fd);
  poll_line("nb-poll", fd, POLLIN | POLLOUT, 0);
  recv_line("nb-recv", fd);
  connect_line("nb-connect-again", fd, address);
  poll_line("nb-poll-reopened", fd, POLLIN | POLLOUT, 0);
  recv_line("nb-recv-reopened", fd);
  close(fd);
}

// A read takes the refusal, then reads end of file.
static void nonblocking_recv_rows(const struct sockaddr_in *address) {
  int fd = tcp_socket(SOCK_NONBLOCK);
  connect_line("nb-recv-connect", fd, address);
  poll_line("nb-recv-poll", fd, POLLOUT, HANG_MS);
  recv_line("nb-recv-first", fd);
  recv_line("nb-recv-second", fd);
  close(fd);
}

// A second connect reports the pending refusal, and a third starts a new attempt.
static void nonblocking_reconnect_rows(const struct sockaddr_in *address) {
  int fd = tcp_socket(SOCK_NONBLOCK);
  connect_line("nb-reconnect-first", fd, address);
  poll_line("nb-reconnect-poll", fd, POLLOUT, HANG_MS);
  connect_line("nb-reconnect-second", fd, address);
  connect_line("nb-reconnect-third", fd, address);
  poll_line("nb-reconnect-third-poll", fd, POLLOUT, HANG_MS);
  so_error_line("nb-reconnect-third-so-error", fd);
  close(fd);
}

// Reading SO_ERROR consumes the errno. Only connect acknowledges the failed attempt.
static void listen_rows(const struct sockaddr_in *address) {
  int fd = tcp_socket(SOCK_NONBLOCK);
  connect_line("listen-connect", fd, address);
  poll_line("listen-poll", fd, POLLOUT, HANG_MS);
  result_line("listen-pending", listen(fd, 1));
  so_error_line("listen-so-error", fd);
  result_line("listen-after-so-error", listen(fd, 1));
  connect_line("listen-ack", fd, address);
  result_line("listen-reopened", listen(fd, 1));
  close(fd);

  fd = tcp_socket(SOCK_NONBLOCK);
  connect_line("listen-direct-connect", fd, address);
  poll_line("listen-direct-poll", fd, POLLOUT, HANG_MS);
  result_line("listen-direct-pending", listen(fd, 1));
  connect_line("listen-direct-ack", fd, address);
  result_line("listen-direct-reopened", listen(fd, 1));
  close(fd);
}

static void blocking_rows(const struct sockaddr_in *address) {
  int fd = tcp_socket(0);
  connect_line("blocking-connect", fd, address);
  so_error_line("blocking-so-error", fd);
  poll_line("blocking-poll", fd, POLLIN | POLLOUT, 0);
  recv_line("blocking-recv", fd);
  connect_line("blocking-connect-again", fd, address);
  close(fd);
}

// A shutdown after the refusal fails ENOTCONN, but inet_shutdown moves the connecting socket to
// SS_DISCONNECTING: every later connect fails EINVAL, and the refusal stays in SO_ERROR.
static void shutdown_rows(const struct sockaddr_in *address) {
  int fd = tcp_socket(SOCK_NONBLOCK);
  connect_line("shut-connect", fd, address);
  poll_line("shut-poll", fd, POLLOUT, HANG_MS);
  result_line("shut-shutdown", shutdown(fd, SHUT_RDWR));
  result_line("shut-listen", listen(fd, 1));
  connect_line("shut-connect-again", fd, address);
  so_error_line("shut-so-error", fd);
  result_line("shut-listen-after-so-error", listen(fd, 1));
  poll_line("shut-poll-after", fd, POLLIN | POLLOUT, 0);
  recv_line("shut-recv", fd);
  connect_line("shut-connect-third", fd, address);
  close(fd);
}

// Nothing listens on port zero, so a connect to it is refused the same way.
static void port_zero_rows(void) {
  struct sockaddr_in address = {.sin_family = AF_INET};
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int fd = tcp_socket(SOCK_NONBLOCK);
  connect_line("zero-connect", fd, &address);
  poll_line("zero-poll-out", fd, POLLOUT, HANG_MS);
  so_error_line("zero-so-error", fd);
  close(fd);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  struct sockaddr_in address = closed_port();
  nonblocking_rows(&address);
  nonblocking_recv_rows(&address);
  nonblocking_reconnect_rows(&address);
  listen_rows(&address);
  blocking_rows(&address);
  shutdown_rows(&address);
  port_zero_rows();
  return 0;
}
