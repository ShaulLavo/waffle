// Sends and writes on sockets that were never connected, printing each result and how many
// SIGPIPEs it raised. Linux's tcp_sendmsg fails a TCP socket that is not connected with EPIPE
// (sk_stream_wait_connect), after any pending error, and signals unless MSG_NOSIGNAL is set; a
// Unix stream socket reports ENOTCONN and a UDP socket with no destination EDESTADDRREQ, neither
// signalling. Built natively and as a Waffle command; both must print
// fixtures/libc-socket-unconnected.expected.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

// A hang cap for the wait on a loopback refusal; it arrives at once.
#define ARRIVAL_WAIT_MS 5000

static volatile sig_atomic_t sigpipes;

static void count_sigpipe(int signal) {
  (void)signal;
  sigpipes++;
}

static void fail(const char *what) {
  printf("FAIL %s: %s\n", what, strerror(errno));
  exit(1);
}

static const char *errno_name(int error) {
  switch (error) {
  case EPIPE:
    return "EPIPE";
  case ENOTCONN:
    return "ENOTCONN";
  case EDESTADDRREQ:
    return "EDESTADDRREQ";
  case ECONNREFUSED:
    return "ECONNREFUSED";
  default:
    return strerror(error);
  }
}

// A send or write's result, and how many SIGPIPEs it raised.
static void result_line(const char *label, ssize_t count, int before) {
  int raised = sigpipes - before;
  if (count < 0) printf("%s -1 %s sigpipe=%d\n", label, errno_name(errno), raised);
  else printf("%s %zd sigpipe=%d\n", label, count, raised);
}

static void send_line(const char *label, int fd, size_t length, int flags) {
  int before = sigpipes;
  result_line(label, send(fd, "x", length, flags), before);
}

static void write_line(const char *label, int fd) {
  int before = sigpipes;
  result_line(label, write(fd, "x", 1), before);
}

static int tcp_socket(void) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) fail("socket");
  return fd;
}

static struct sockaddr_in loopback(void) {
  struct sockaddr_in address = {.sin_family = AF_INET};
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return address;
}

// A loopback port nothing listens on: bound by a listener that then closed.
static struct sockaddr_in closed_port(void) {
  struct sockaddr_in address = loopback();
  int fd = tcp_socket();
  socklen_t length = sizeof address;
  if (bind(fd, (struct sockaddr *)&address, sizeof address) != 0) fail("bind");
  if (listen(fd, 1) != 0) fail("listen");
  if (getsockname(fd, (struct sockaddr *)&address, &length) != 0) fail("getsockname");
  close(fd);
  return address;
}

static void tcp_rows(void) {
  int fd = tcp_socket();
  send_line("tcp-fresh-send", fd, 1, 0);
  send_line("tcp-fresh-send-nosignal", fd, 1, MSG_NOSIGNAL);
  send_line("tcp-fresh-empty", fd, 0, 0);
  write_line("tcp-fresh-write", fd);
  struct sockaddr_in address = loopback();
  if (bind(fd, (struct sockaddr *)&address, sizeof address) != 0) fail("bind");
  send_line("tcp-bound-send", fd, 1, 0);
  if (listen(fd, 1) != 0) fail("listen");
  send_line("tcp-listening-send", fd, 1, 0);
  send_line("tcp-listening-send-nosignal", fd, 1, MSG_NOSIGNAL);
  close(fd);
}

// A refused connect leaves its error pending until something reads it: the first send reports
// it without a signal, and the next fails EPIPE.
static void refused_rows(void) {
  struct sockaddr_in address = closed_port();
  int fd = tcp_socket();
  if (fcntl(fd, F_SETFL, O_NONBLOCK) != 0) fail("O_NONBLOCK");
  if (connect(fd, (struct sockaddr *)&address, sizeof address) == 0) fail("connect succeeded");
  if (errno == EINPROGRESS) {
    struct pollfd entry = {.fd = fd, .events = POLLOUT};
    if (poll(&entry, 1, ARRIVAL_WAIT_MS) != 1) fail("the refusal never arrived");
  }
  send_line("tcp-refused-send", fd, 1, 0);
  send_line("tcp-refused-send-again", fd, 1, 0);
  close(fd);
}

static void other_rows(void) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) fail("unix socket");
  send_line("unix-fresh-send", fd, 1, 0);
  send_line("unix-fresh-empty", fd, 0, 0);
  write_line("unix-fresh-write", fd);
  close(fd);
  fd = socket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) fail("udp socket");
  send_line("udp-fresh-send", fd, 1, 0);
  close(fd);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (signal(SIGPIPE, count_sigpipe) == SIG_ERR) fail("signal");
  tcp_rows();
  refused_rows();
  other_rows();
  return 0;
}
