// poll(2) on TCP loopback, Unix stream and UDP sockets through each shutdown, a full send
// buffer, a peer's close or reset, a listener's close and a refusal, printing every revents bit
// by name. Compare empty sends, writes and vectored writes on sockets, and empty writes
// on a pipe with no reader. Both builds must print fixtures/libc-socket-poll.expected.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <unistd.h>

// A hang cap for the waits on loopback traffic; each finishes at once.
#define ARRIVAL_WAIT_MS 5000

static void fail(const char *what) {
  printf("FAIL %s: %s\n", what, strerror(errno));
  exit(1);
}

static const struct {
  short bit;
  const char *name;
} poll_bits[] = {
    {POLLIN, "IN"},   {POLLPRI, "PRI"},   {POLLOUT, "OUT"},
    {POLLERR, "ERR"}, {POLLHUP, "HUP"}, {POLLNVAL, "NVAL"},
};

// The descriptor's revents for POLLIN | POLLOUT, every bit by name.
static void poll_line(const char *label, int fd) {
  struct pollfd entry = {.fd = fd, .events = POLLIN | POLLOUT};
  if (poll(&entry, 1, 0) < 0) fail("poll");
  printf("%s", label);
  int rest = entry.revents;
  const char *separator = " ";
  for (size_t i = 0; i < sizeof poll_bits / sizeof poll_bits[0]; i++) {
    if ((rest & poll_bits[i].bit) == 0) continue;
    printf("%s%s", separator, poll_bits[i].name);
    separator = "|";
    rest &= ~poll_bits[i].bit;
  }
  if (rest != 0) printf("%s0x%x", separator, rest);
  if (entry.revents == 0) printf(" 0");
  printf("\n");
}

static const char *errno_name(int error) {
  if (error == 0) return "0";
  if (error == ECONNRESET) return "ECONNRESET";
  if (error == EPIPE) return "EPIPE";
  return strerror(error);
}

// A read's result: the byte count, or -1 and the errno's name.
static void read_line(const char *label, int fd) {
  char bytes[16];
  ssize_t count = read(fd, bytes, sizeof bytes);
  if (count >= 0) printf("%s %zd\n", label, count);
  else printf("%s -1 %s\n", label, errno_name(errno));
}

// A one-byte send's result, with SIGPIPE suppressed.
static void send_line(const char *label, int fd) {
  ssize_t count = send(fd, "z", 1, MSG_NOSIGNAL);
  if (count >= 0) printf("%s %zd\n", label, count);
  else printf("%s -1 %s\n", label, errno_name(errno));
}

// SIGPIPEs raised so far, counted by a handler so a send or write that raises one survives it.
static volatile sig_atomic_t sigpipes;
static void count_sigpipe(int signal) {
  (void)signal;
  sigpipes++;
}

// An empty send or write's result, and how many SIGPIPEs it raised.
static void empty_line(const char *label, ssize_t count, int raised) {
  if (count < 0)
    printf("%s -1 %s sigpipe=%d\n", label, errno_name(errno), raised);
  else
    printf("%s %zd sigpipe=%d\n", label, count, raised);
}
static void empty_send_line(const char *label, int fd, int flags) {
  int before = sigpipes;
  errno = 0;
  ssize_t count = send(fd, "", 0, flags);
  empty_line(label, count, sigpipes - before);
}
// Plain write uses fd_write. Exercise the separate runtime_proc import against the same
// Linux write on descriptors whose write result stays the same across both calls.
#ifdef __wasi__
__attribute__((import_module("runtime_proc"), import_name("write")))
extern int proc_write(int fd, const void *buf, size_t len);
#endif

static void empty_writes(const char *label, int fd) {
  int before = sigpipes;
  errno = 0;
  ssize_t count = write(fd, "", 0);
  empty_line(label, count, sigpipes - before);

  printf("proc-");
  before = sigpipes;
#ifdef __wasi__
  count = proc_write(fd, "", 0);
  if (count < 0) {
    errno = -count;
    count = -1;
  }
#else
  count = write(fd, "", 0);
#endif
  empty_line(label, count, sigpipes - before);
}
// Linux's writev returns 0 for no bytes without reaching the socket, whatever its state.
static void empty_writev_line(const char *label, int fd) {
  int before = sigpipes;
  struct iovec none = {.iov_base = "", .iov_len = 0};
  errno = 0;
  ssize_t count = writev(fd, &none, 1);
  empty_line(label, count, sigpipes - before);
}

static void so_error_line(const char *label, int fd) {
  int error = 0;
  socklen_t length = sizeof error;
  if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) != 0) fail("SO_ERROR");
  printf("%s %s\n", label, errno_name(error));
}

// Waits for the peer's reset, which Linux delivers after the call that caused it returns.
static void wait_error(int fd, const char *what) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  for (int waited = 0; waited < ARRIVAL_WAIT_MS; waited += 10) {
    if (poll(&entry, 1, 10) < 0) fail("poll");
    if ((entry.revents & POLLERR) != 0) return;
  }
  fail(what);
}

// Writes without blocking until the send buffer is full.
static void fill(int fd) {
  static char chunk[65536];
  if (fcntl(fd, F_SETFL, O_NONBLOCK) != 0) fail("fill O_NONBLOCK");
  while (write(fd, chunk, sizeof chunk) > 0) continue;
  if (errno != EAGAIN) fail("fill");
}

static void wait_readable(int fd, const char *what) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  if (poll(&entry, 1, ARRIVAL_WAIT_MS) != 1) fail(what);
}

static struct sockaddr_in loopback(void) {
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = 0};
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return address;
}

// A listener on an ephemeral loopback port, its address in *address.
static int listener(struct sockaddr_in *address) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) fail("socket");
  *address = loopback();
  if (bind(fd, (struct sockaddr *)address, sizeof *address) != 0) fail("bind");
  if (listen(fd, 4) != 0) fail("listen");
  socklen_t length = sizeof *address;
  if (getsockname(fd, (struct sockaddr *)address, &length) != 0) fail("getsockname");
  return fd;
}

// A connected pair: *client connected to the returned accepted socket.
static int connected_pair(int *client) {
  struct sockaddr_in address;
  int server = listener(&address);
  *client = socket(AF_INET, SOCK_STREAM, 0);
  if (*client < 0) fail("socket");
  if (connect(*client, (struct sockaddr *)&address, sizeof address) != 0) fail("connect");
  int accepted = accept(server, NULL, NULL);
  if (accepted < 0) fail("accept");
  close(server);
  return accepted;
}

static void shutdown_rows(void) {
  int client;
  int peer = connected_pair(&client);
  poll_line("connected", client);
  // The peer's FIN: readable at end of file, still writable, not hung up.
  if (shutdown(peer, SHUT_WR) != 0) fail("peer SHUT_WR");
  wait_readable(client, "the peer's FIN never arrived");
  poll_line("peer-fin", client);
  // Shutting this side's writes as well shuts both directions.
  if (shutdown(client, SHUT_WR) != 0) fail("SHUT_WR after FIN");
  poll_line("peer-fin-shut-wr", client);
  close(client);
  close(peer);

  peer = connected_pair(&client);
  if (shutdown(client, SHUT_WR) != 0) fail("SHUT_WR");
  poll_line("shut-wr", client);
  close(client);
  close(peer);

  // tcp_poll reports OUT once sends are shut, even with no room to send.
  peer = connected_pair(&client);
  fill(client);
  poll_line("full", client);
  if (shutdown(client, SHUT_WR) != 0) fail("SHUT_WR when full");
  poll_line("full-shut-wr", client);
  close(client);
  close(peer);

  peer = connected_pair(&client);
  if (shutdown(client, SHUT_RD) != 0) fail("SHUT_RD");
  poll_line("shut-rd", client);
  if (shutdown(client, SHUT_WR) != 0) fail("SHUT_WR after SHUT_RD");
  poll_line("shut-rd-shut-wr", client);
  close(client);
  close(peer);
}

// A refused connect shuts both directions. Linux refuses a nonblocking loopback connect after
// EINPROGRESS and Waffle at once, as POSIX allows either, so the refusal prints the same line.
static void refused_rows(void) {
  struct sockaddr_in address;
  int closed = listener(&address);
  close(closed);
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) fail("socket");
  poll_line("fresh", fd);
  if (fcntl(fd, F_SETFL, O_NONBLOCK) != 0) fail("O_NONBLOCK");
  int error = connect(fd, (struct sockaddr *)&address, sizeof address) == 0 ? 0 : errno;
  if (error == EINPROGRESS) {
    struct pollfd entry = {.fd = fd, .events = POLLOUT};
    if (poll(&entry, 1, ARRIVAL_WAIT_MS) != 1) fail("the refusal never arrived");
    socklen_t length = sizeof error;
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) != 0) fail("SO_ERROR");
  }
  printf("connect %s\n", error == ECONNREFUSED ? "ECONNREFUSED" : strerror(error));
  poll_line("refused", fd);
  close(fd);
}

// Linux's tcp_close resets the peer in place of the FIN when received bytes are unread or
// SO_LINGER is on with no time. The peer reads its queued bytes, then the error once: ECONNRESET,
// or EPIPE after the peer's FIN, which a read reports first.
static void reset_rows(void) {
  int client;
  int peer = connected_pair(&client);
  if (send(client, "x", 1, 0) != 1) fail("send");
  wait_readable(peer, "the byte never arrived");
  close(peer);
  wait_error(client, "the unread close never reset");
  poll_line("reset-unread", client);
  read_line("reset-read", client);
  read_line("reset-read-again", client);
  poll_line("reset-after-read", client);
  send_line("reset-send", client);
  close(client);

  peer = connected_pair(&client);
  if (send(peer, "abc", 3, 0) != 3) fail("send");
  if (send(client, "x", 1, 0) != 1) fail("send");
  wait_readable(peer, "the byte never arrived");
  close(peer);
  wait_error(client, "the unread close never reset");
  read_line("reset-queued-read", client);
  read_line("reset-queued-read-again", client);
  close(client);

  peer = connected_pair(&client);
  if (shutdown(peer, SHUT_WR) != 0) fail("SHUT_WR");
  wait_readable(client, "the FIN never arrived");
  if (send(client, "x", 1, 0) != 1) fail("send");
  wait_readable(peer, "the byte never arrived");
  close(peer);
  wait_error(client, "the unread close never reset");
  poll_line("reset-after-fin", client);
  read_line("reset-after-fin-read", client);
  so_error_line("reset-after-fin-so-error", client);
  close(client);

  peer = connected_pair(&client);
  struct linger linger = {.l_onoff = 1, .l_linger = 0};
  if (setsockopt(peer, SOL_SOCKET, SO_LINGER, &linger, sizeof linger) != 0) fail("SO_LINGER");
  close(peer);
  wait_error(client, "the lingering close never reset");
  poll_line("reset-linger", client);
  // A send reports the pending reset once, as Linux's sk_stream_error does; the read then ends.
  send_line("reset-linger-send", client);
  read_line("reset-linger-read", client);
  close(client);

  // A socket that shut only its own writes still takes the peer's reset.
  peer = connected_pair(&client);
  if (send(client, "x", 1, 0) != 1) fail("send");
  wait_readable(peer, "the byte never arrived");
  if (shutdown(client, SHUT_WR) != 0) fail("SHUT_WR");
  close(peer);
  wait_error(client, "the unread close never reset");
  poll_line("reset-after-shut-wr", client);
  read_line("reset-after-shut-wr-read", client);
  close(client);

  // A connection already shut both ways is closed, and tcp_reset ignores the peer's reset.
  peer = connected_pair(&client);
  if (shutdown(peer, SHUT_WR) != 0) fail("SHUT_WR");
  wait_readable(client, "the FIN never arrived");
  if (send(client, "x", 1, 0) != 1) fail("send");
  wait_readable(peer, "the byte never arrived");
  if (shutdown(client, SHUT_WR) != 0) fail("SHUT_WR");
  close(peer);
  poll_line("closed-both-ways", client);
  so_error_line("closed-both-ways-so-error", client);
  read_line("closed-both-ways-read", client);
  close(client);

  // A peer that closed cleanly answers the next send with a reset: EPIPE, as the FIN came first.
  peer = connected_pair(&client);
  close(peer);
  wait_readable(client, "the FIN never arrived");
  poll_line("closed-peer", client);
  send_line("closed-peer-send", client);
  wait_error(client, "the send never drew a reset");
  poll_line("closed-peer-reset", client);
  read_line("closed-peer-read", client);
  so_error_line("closed-peer-so-error", client);
  send_line("closed-peer-send-again", client);
  close(client);

  // A peer that only shut its writes still takes bytes.
  peer = connected_pair(&client);
  if (shutdown(peer, SHUT_WR) != 0) fail("SHUT_WR");
  wait_readable(client, "the FIN never arrived");
  send_line("half-closed-send", client);
  wait_readable(peer, "the byte never arrived");
  poll_line("half-closed", client);
  close(client);
  close(peer);
}

// A Unix stream socket shuts like TCP, except that the peer's close shuts both directions.
static void unix_rows(void) {
  int fresh = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fresh < 0) fail("unix socket");
  poll_line("unix-fresh", fresh);
  close(fresh);

  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  poll_line("unix-connected", pair[0]);
  if (shutdown(pair[0], SHUT_WR) != 0) fail("unix SHUT_WR");
  poll_line("unix-shut-wr", pair[0]);
  wait_readable(pair[1], "the unix peer's shutdown never arrived");
  poll_line("unix-peer-shut-wr", pair[1]);
  close(pair[0]);
  close(pair[1]);

  // unix_poll reports OUT only while the send buffer has room, shut or not.
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  fill(pair[0]);
  poll_line("unix-full", pair[0]);
  if (shutdown(pair[0], SHUT_WR) != 0) fail("unix SHUT_WR when full");
  poll_line("unix-full-shut-wr", pair[0]);
  close(pair[0]);
  close(pair[1]);

  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  close(pair[1]);
  wait_readable(pair[0], "the unix peer's close never arrived");
  poll_line("unix-peer-closed", pair[0]);
  close(pair[0]);

  // A peer that closes with bytes it never read resets this end: the read fails ECONNRESET once.
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  if (write(pair[0], "x", 1) != 1) fail("unix write");
  close(pair[1]);
  wait_readable(pair[0], "the unread unix peer's close never arrived");
  poll_line("unix-peer-closed-unread", pair[0]);
  send_line("unix-reset-send", pair[0]);
  read_line("unix-reset-read", pair[0]);
  poll_line("unix-after-reset", pair[0]);
  read_line("unix-after-reset-read", pair[0]);
  close(pair[0]);
}

// A connected UDP socket that sends to a closed port has the refusal pending: datagram_poll
// reports ERR, not a readable socket, until SO_ERROR takes it.
static void udp_rows(void) {
  struct sockaddr_in address;
  int closed = socket(AF_INET, SOCK_DGRAM, 0);
  if (closed < 0) fail("udp socket");
  address = loopback();
  if (bind(closed, (struct sockaddr *)&address, sizeof address) != 0) fail("udp bind");
  socklen_t length = sizeof address;
  if (getsockname(closed, (struct sockaddr *)&address, &length) != 0) fail("udp getsockname");
  close(closed);
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) fail("udp socket");
  if (connect(fd, (struct sockaddr *)&address, sizeof address) != 0) fail("udp connect");
  poll_line("udp-connected", fd);
  if (send(fd, "x", 1, 0) != 1) fail("udp send");
  // Waits on POLLIN, which the error does not set: poll reports ERR whatever was asked for.
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  if (poll(&entry, 1, ARRIVAL_WAIT_MS) != 1) fail("the udp refusal never arrived");
  poll_line("udp-refused", fd);
  int error = 0;
  length = sizeof error;
  if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) != 0) fail("udp SO_ERROR");
  printf("udp-so-error %s\n", error == ECONNREFUSED ? "ECONNREFUSED" : strerror(error));
  poll_line("udp-after-error", fd);
  close(fd);
}

// A closing listener resets the connections it never accepted, TCP and Unix alike.
static void listener_rows(void) {
  struct sockaddr_in address;
  int server = listener(&address);
  int client = socket(AF_INET, SOCK_STREAM, 0);
  if (client < 0) fail("socket");
  if (connect(client, (struct sockaddr *)&address, sizeof address) != 0) fail("connect");
  close(server);
  wait_error(client, "the listener's close never reset");
  poll_line("listener-closed", client);
  read_line("listener-closed-read", client);
  read_line("listener-closed-read-again", client);
  close(client);

  struct sockaddr_un name = {.sun_family = AF_UNIX};
  static const char abstract[] = "\0libc-socket-poll-listener";
  memcpy(name.sun_path, abstract, sizeof abstract - 1);
  socklen_t length = offsetof(struct sockaddr_un, sun_path) + sizeof abstract - 1;
  server = socket(AF_UNIX, SOCK_STREAM, 0);
  if (server < 0) fail("unix socket");
  if (bind(server, (struct sockaddr *)&name, length) != 0) fail("unix bind");
  if (listen(server, 4) != 0) fail("unix listen");
  client = socket(AF_UNIX, SOCK_STREAM, 0);
  if (client < 0) fail("unix socket");
  if (connect(client, (struct sockaddr *)&name, length) != 0) fail("unix connect");
  close(server);
  wait_error(client, "the unix listener's close never reset");
  poll_line("unix-listener-closed", client);
  read_line("unix-listener-closed-read", client);
  read_line("unix-listener-closed-read-again", client);
  close(client);
}

// An empty send or write fails once sends are shut, as Linux checks that before the size, and
// raises SIGPIPE unless MSG_NOSIGNAL says not to.
static void empty_rows(void) {
  int client = socket(AF_INET, SOCK_STREAM, 0);
  if (client < 0) fail("socket");
  empty_writes("tcp-fresh-write-empty", client);
  close(client);

  int peer = connected_pair(&client);
  empty_send_line("empty-connected", client, 0);
  empty_writes("empty-connected-write", client);
  if (shutdown(client, SHUT_WR) != 0) fail("SHUT_WR");
  empty_send_line("empty-shut-wr", client, 0);
  empty_writes("empty-shut-wr-write", client);
  empty_writev_line("empty-shut-wr-writev", client);
  close(client);
  close(peer);

  peer = connected_pair(&client);
  close(peer);
  wait_readable(client, "the FIN never arrived");
  empty_send_line("empty-closed-peer", client, 0);
  close(client);

  peer = connected_pair(&client);
  struct linger linger = {.l_onoff = 1, .l_linger = 0};
  if (setsockopt(peer, SOL_SOCKET, SO_LINGER, &linger, sizeof linger) != 0) fail("SO_LINGER");
  close(peer);
  wait_error(client, "the lingering close never reset");
  empty_send_line("empty-reset", client, 0);
  empty_send_line("empty-reset-again", client, 0);
  empty_send_line("empty-reset-nosignal", client, MSG_NOSIGNAL);
  empty_writes("empty-reset-write", client);
  empty_writev_line("empty-reset-writev", client);
  close(client);

  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  close(pair[1]);
  empty_send_line("unix-empty-closed-peer", pair[0], 0);
  empty_writev_line("unix-empty-closed-peer-writev", pair[0]);
  close(pair[0]);

  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  if (shutdown(pair[0], SHUT_WR) != 0) fail("unix SHUT_WR");
  empty_send_line("unix-empty-shut-wr", pair[0], 0);
  empty_writes("unix-empty-shut-wr-write", pair[0]);
  close(pair[0]);
  close(pair[1]);

  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  if (write(pair[0], "x", 1) != 1) fail("unix write");
  close(pair[1]);
  empty_send_line("unix-empty-reset", pair[0], 0);
  read_line("unix-empty-reset-read", pair[0]);
  close(pair[0]);

  if (pipe(pair) != 0) fail("pipe");
  close(pair[0]);
  empty_writes("empty-pipe-no-reader", pair[1]);
  close(pair[1]);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  shutdown_rows();
  refused_rows();
  reset_rows();
  unix_rows();
  udp_rows();
  listener_rows();
  if (signal(SIGPIPE, count_sigpipe) == SIG_ERR) fail("signal");
  empty_rows();
  return 0;
}
