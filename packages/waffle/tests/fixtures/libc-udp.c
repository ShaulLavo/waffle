// UDP over the virtual loopback through the patched libc (waffle-sockets.o):
// datagram boundaries, sources, flags, connected peers, ports, budgets and
// descriptor inheritance across posix_spawn.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#define CHECK(cond)                                                            \
  do {                                                                         \
    if (!(cond)) {                                                             \
      fprintf(stderr, "FAIL line %d: %s (errno=%d %s)\n", __LINE__, #cond,     \
              errno, strerror(errno));                                         \
      exit(1);                                                                 \
    }                                                                          \
  } while (0)

_Static_assert(MSG_TRUNC == 0x20 && MSG_PEEK == 1, "C MSG_TRUNC differs from MSG_PEEK");

static struct sockaddr_in loopback4(in_port_t port) {
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof(sin));
  sin.sin_family = AF_INET;
  sin.sin_port = port;
  sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return sin;
}

static struct sockaddr_in6 address6(const struct in6_addr *addr, in_port_t port) {
  struct sockaddr_in6 sin6;
  memset(&sin6, 0, sizeof(sin6));
  sin6.sin6_family = AF_INET6;
  sin6.sin6_port = port;
  sin6.sin6_addr = *addr;
  return sin6;
}

static int udp4_bound(in_port_t port) {
  int fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
  CHECK(fd >= 0);
  struct sockaddr_in sin = loopback4(port);
  CHECK(bind(fd, (struct sockaddr *)&sin, sizeof(sin)) == 0);
  return fd;
}

static in_port_t port_of(int fd) {
  struct sockaddr_storage ss;
  socklen_t len = sizeof(ss);
  CHECK(getsockname(fd, (struct sockaddr *)&ss, &len) == 0);
  if (ss.ss_family == AF_INET)
    return ((struct sockaddr_in *)&ss)->sin_port;
  CHECK(ss.ss_family == AF_INET6);
  return ((struct sockaddr_in6 *)&ss)->sin6_port;
}

static void send4(int fd, in_port_t port, const char *text) {
  struct sockaddr_in to = loopback4(port);
  size_t len = strlen(text);
  CHECK(sendto(fd, text, len, 0, (struct sockaddr *)&to, sizeof(to)) == (ssize_t)len);
}

static void test_echo(void) {
  int server = udp4_bound(0);
  int client = socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(client >= 0);
  int type = 0;
  socklen_t type_len = sizeof(type);
  CHECK(getsockopt(client, SOL_SOCKET, SO_TYPE, &type, &type_len) == 0);
  CHECK(type == SOCK_DGRAM);
  int on = 1;
  CHECK(setsockopt(client, SOL_SOCKET, SO_BROADCAST, &on, sizeof(on)) == -1 &&
        errno == EOPNOTSUPP);

  send4(client, port_of(server), "ping");
  struct sockaddr_in from;
  socklen_t from_len = sizeof(from);
  char buf[64];
  ssize_t n = recvfrom(server, buf, sizeof(buf), 0, (struct sockaddr *)&from, &from_len);
  CHECK(n == 4 && memcmp(buf, "ping", 4) == 0);
  CHECK(from_len == sizeof(from) && from.sin_family == AF_INET);
  CHECK(from.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
  CHECK(from.sin_port == port_of(client));
  CHECK(sendto(server, "pong", 4, 0, (struct sockaddr *)&from, from_len) == 4);
  n = recv(client, buf, sizeof(buf), 0);
  CHECK(n == 4 && memcmp(buf, "pong", 4) == 0);

  // Record boundaries: two sends are two receives, and an empty datagram is a record.
  send4(client, port_of(server), "one");
  struct sockaddr_in to = loopback4(port_of(server));
  CHECK(sendto(client, "", 0, 0, (struct sockaddr *)&to, sizeof(to)) == 0);
  send4(client, port_of(server), "three");
  CHECK(recv(server, buf, sizeof(buf), 0) == 3);
  CHECK(recv(server, buf, sizeof(buf), 0) == 0);
  CHECK(recv(server, buf, sizeof(buf), 0) == 5 && memcmp(buf, "three", 5) == 0);
  CHECK(close(client) == 0);
  CHECK(close(server) == 0);
}

static ssize_t recv_msg(int fd, char *a, size_t a_len, char *b, size_t b_len, int flags,
                        struct sockaddr_storage *from, socklen_t *from_len, int *msg_flags) {
  struct iovec iov[2] = {{a, a_len}, {b, b_len}};
  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_name = from;
  msg.msg_namelen = from != NULL ? sizeof(*from) : 0;
  msg.msg_iov = iov;
  msg.msg_iovlen = 2;
  msg.msg_flags = -1;
  ssize_t n = recvmsg(fd, &msg, flags);
  if (from_len != NULL)
    *from_len = msg.msg_namelen;
  *msg_flags = msg.msg_flags;
  return n;
}

static void test_flag_matrix(void) {
  int server = udp4_bound(0);
  int client = udp4_bound(0);
  char a[3], b[3];
  struct sockaddr_storage from;
  socklen_t from_len = 0;
  int msg_flags = 0;
  send4(client, port_of(server), "abcdefgh");

  // PEEK: copies 6 bytes across both iovecs, keeps the record, reports truncation.
  memset(a, 0, sizeof(a));
  memset(b, 0, sizeof(b));
  ssize_t n = recv_msg(server, a, 3, b, 3, MSG_PEEK, &from, &from_len, &msg_flags);
  CHECK(n == 6 && memcmp(a, "abc", 3) == 0 && memcmp(b, "def", 3) == 0);
  CHECK(msg_flags == MSG_TRUNC);
  CHECK(from_len == sizeof(struct sockaddr_in) && from.ss_family == AF_INET);
  CHECK(((struct sockaddr_in *)&from)->sin_port == port_of(client));
  // PEEK|TRUNC: the full length, still queued.
  n = recv_msg(server, a, 3, b, 3, MSG_PEEK | MSG_TRUNC, NULL, NULL, &msg_flags);
  CHECK(n == 8 && msg_flags == MSG_TRUNC);
  // TRUNC: the full length, only the copied bytes scattered, record taken.
  memset(b, 0, sizeof(b));
  n = recv_msg(server, a, 3, b, 3, MSG_TRUNC, NULL, NULL, &msg_flags);
  CHECK(n == 8 && msg_flags == MSG_TRUNC && memcmp(b, "def", 3) == 0);
  CHECK(recv(server, a, 3, MSG_DONTWAIT) == -1 && errno == EAGAIN);

  // Neither: a truncated receive with no input flags still reports MSG_TRUNC.
  send4(client, port_of(server), "0123456789");
  n = recv_msg(server, a, 3, b, 3, 0, NULL, NULL, &msg_flags);
  CHECK(n == 6 && msg_flags == MSG_TRUNC);
  send4(client, port_of(server), "fits");
  n = recv_msg(server, a, 3, b, 3, 0, NULL, NULL, &msg_flags);
  CHECK(n == 4 && msg_flags == 0);
  // recv() with MSG_TRUNC reports the full length too.
  send4(client, port_of(server), "longer than three");
  CHECK(recv(server, a, 3, MSG_TRUNC) == 17);

  // sendmsg with msg_name sends one datagram to that address.
  char part1[] = "gath", part2[] = "ered";
  struct iovec siov[2] = {{part1, 4}, {part2, 4}};
  struct sockaddr_in to = loopback4(port_of(server));
  struct msghdr smsg;
  memset(&smsg, 0, sizeof(smsg));
  smsg.msg_name = &to;
  smsg.msg_namelen = sizeof(to);
  smsg.msg_iov = siov;
  smsg.msg_iovlen = 2;
  CHECK(sendmsg(client, &smsg, 0) == 8);
  char whole[16];
  CHECK(recv(server, whole, sizeof(whole), 0) == 8 && memcmp(whole, "gathered", 8) == 0);
  CHECK(close(client) == 0);
  CHECK(close(server) == 0);
}

static void test_nonblocking_poll(void) {
  int server = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK, 0);
  CHECK(server >= 0);
  struct sockaddr_in sin = loopback4(0);
  CHECK(bind(server, (struct sockaddr *)&sin, sizeof(sin)) == 0);
  char buf[8];
  CHECK(recv(server, buf, sizeof(buf), 0) == -1 && errno == EAGAIN);
  struct pollfd pfd = {server, POLLIN | POLLOUT, 0};
  CHECK(poll(&pfd, 1, 0) == 1 && pfd.revents == POLLOUT);
  int client = socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(client >= 0);
  send4(client, port_of(server), "wake");
  pfd.events = POLLIN;
  pfd.revents = 0;
  CHECK(poll(&pfd, 1, 1000) == 1 && (pfd.revents & POLLIN) != 0);
  CHECK(recv(server, buf, sizeof(buf), 0) == 4);
  CHECK(close(client) == 0);
  CHECK(close(server) == 0);
}

static void test_connect_filter_unspec(void) {
  int server = udp4_bound(0);
  int other = udp4_bound(0);
  int client = socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(client >= 0);
  char buf[32];
  CHECK(send(client, "x", 1, 0) == -1 && errno == EDESTADDRREQ);
  struct sockaddr_in peer = loopback4(port_of(server));
  CHECK(connect(client, (struct sockaddr *)&peer, sizeof(peer)) == 0);
  struct sockaddr_in name;
  socklen_t name_len = sizeof(name);
  CHECK(getsockname(client, (struct sockaddr *)&name, &name_len) == 0);
  CHECK(name.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
  name_len = sizeof(name);
  CHECK(getpeername(client, (struct sockaddr *)&name, &name_len) == 0);
  CHECK(name.sin_port == port_of(server));

  send4(other, port_of(client), "filtered");
  send4(server, port_of(client), "accepted");
  CHECK(recv(client, buf, sizeof(buf), 0) == 8 && memcmp(buf, "accepted", 8) == 0);
  CHECK(recv(client, buf, sizeof(buf), MSG_DONTWAIT) == -1 && errno == EAGAIN);
  CHECK(send(client, "hello", 5, 0) == 5);
  CHECK(recv(server, buf, sizeof(buf), 0) == 5);

  struct sockaddr unspec;
  memset(&unspec, 0, sizeof(unspec));
  unspec.sa_family = AF_UNSPEC;
  CHECK(connect(client, &unspec, sizeof(unspec)) == 0);
  name_len = sizeof(name);
  CHECK(getpeername(client, (struct sockaddr *)&name, &name_len) == -1 && errno == ENOTCONN);
  send4(other, port_of(client), "open again");
  CHECK(recv(client, buf, sizeof(buf), 0) == 10);

  // A connected send nobody receives leaves ECONNREFUSED for the next call and SO_ERROR.
  in_port_t gone = port_of(other);
  CHECK(close(other) == 0);
  peer = loopback4(gone);
  CHECK(connect(client, (struct sockaddr *)&peer, sizeof(peer)) == 0);
  CHECK(send(client, "lost", 4, 0) == 4);
  CHECK(recv(client, buf, sizeof(buf), 0) == -1 && errno == ECONNREFUSED);
  CHECK(send(client, "lost", 4, 0) == 4);
  int so_error = 0;
  socklen_t so_len = sizeof(so_error);
  CHECK(getsockopt(client, SOL_SOCKET, SO_ERROR, &so_error, &so_len) == 0);
  CHECK(so_error == ECONNREFUSED);
  CHECK(close(client) == 0);
  CHECK(close(server) == 0);
}

static void test_dual_stack_and_conflicts(void) {
  int dual = socket(AF_INET6, SOCK_DGRAM, 0);
  CHECK(dual >= 0);
  struct sockaddr_in6 any = address6(&in6addr_any, 0);
  CHECK(bind(dual, (struct sockaddr *)&any, sizeof(any)) == 0);
  in_port_t port = port_of(dual);

  // Ports are strict across aliases, wildcards, families and IPV6_V6ONLY.
  int v4 = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in same4 = loopback4(port);
  CHECK(bind(v4, (struct sockaddr *)&same4, sizeof(same4)) == -1 && errno == EADDRINUSE);
  int v6 = socket(AF_INET6, SOCK_DGRAM, 0);
  int on = 1;
  CHECK(setsockopt(v6, IPPROTO_IPV6, IPV6_V6ONLY, &on, sizeof(on)) == 0);
  struct sockaddr_in6 same6 = address6(&in6addr_loopback, port);
  CHECK(bind(v6, (struct sockaddr *)&same6, sizeof(same6)) == -1 && errno == EADDRINUSE);

  // An IPv4 sender reaches the dual-stack socket, which sees a v4-mapped source.
  int client = socket(AF_INET, SOCK_DGRAM, 0);
  send4(client, port, "mapped");
  struct sockaddr_in6 from;
  socklen_t from_len = sizeof(from);
  char buf[16];
  CHECK(recvfrom(dual, buf, sizeof(buf), 0, (struct sockaddr *)&from, &from_len) == 6);
  CHECK(from.sin6_family == AF_INET6 && IN6_IS_ADDR_V4MAPPED(&from.sin6_addr));
  CHECK(from.sin6_port == port_of(client));
  CHECK(sendto(dual, "back", 4, 0, (struct sockaddr *)&from, from_len) == 4);
  struct sockaddr_in from4;
  socklen_t from4_len = sizeof(from4);
  CHECK(recvfrom(client, buf, sizeof(buf), 0, (struct sockaddr *)&from4, &from4_len) == 4);
  CHECK(from4.sin_addr.s_addr == htonl(INADDR_LOOPBACK) && from4.sin_port == port);

  // An IPV6_V6ONLY socket neither sends to nor hears IPv4.
  struct sockaddr_in6 any6 = address6(&in6addr_any, 0);
  CHECK(bind(v6, (struct sockaddr *)&any6, sizeof(any6)) == 0);
  send4(client, port_of(v6), "unheard");
  CHECK(recv(v6, buf, sizeof(buf), MSG_DONTWAIT) == -1 && errno == EAGAIN);
  CHECK(sendto(v6, "x", 1, 0, (struct sockaddr *)&from, from_len) == -1 && errno == ENETUNREACH);
  struct sockaddr_in6 loop6 = address6(&in6addr_loopback, port_of(v6));
  CHECK(sendto(dual, "v6", 2, 0, (struct sockaddr *)&loop6, sizeof(loop6)) == 2);
  CHECK(recvfrom(v6, buf, sizeof(buf), 0, (struct sockaddr *)&from, &from_len) == 2);
  CHECK(IN6_IS_ADDR_LOOPBACK(&from.sin6_addr));
  CHECK(close(client) == 0);
  CHECK(close(v4) == 0);
  CHECK(close(v6) == 0);
  CHECK(close(dual) == 0);
}

enum {
  /* The largest UDP payloads: 65,535 less the 8-byte UDP header, and for IPv4 its 20-byte header. */
  MAX_IPV4_PAYLOAD = 65507,
  MAX_IPV6_PAYLOAD = 65527,
};

static void test_limits(void) {
  int server = udp4_bound(0);
  int client = socket(AF_INET, SOCK_DGRAM, 0);
  static char big[MAX_IPV6_PAYLOAD + 1];
  struct sockaddr_in to = loopback4(port_of(server));
  CHECK(sendto(client, big, MAX_IPV4_PAYLOAD + 1, 0, (struct sockaddr *)&to, sizeof(to)) == -1 &&
        errno == EMSGSIZE);
  CHECK(sendto(client, big, MAX_IPV4_PAYLOAD, 0, (struct sockaddr *)&to, sizeof(to)) ==
        MAX_IPV4_PAYLOAD);
  CHECK(recv(server, big, sizeof(big), MSG_TRUNC) == MAX_IPV4_PAYLOAD);

  // IPv6 traffic carries 20 bytes more; IPv4 traffic from a dual-stack socket does not.
  int dual = socket(AF_INET6, SOCK_DGRAM, 0);
  int server6 = socket(AF_INET6, SOCK_DGRAM, 0);
  struct sockaddr_in6 any6 = address6(&in6addr_any, 0);
  CHECK(bind(server6, (struct sockaddr *)&any6, sizeof(any6)) == 0);
  struct sockaddr_in6 to6 = address6(&in6addr_loopback, port_of(server6));
  CHECK(sendto(dual, big, MAX_IPV6_PAYLOAD + 1, 0, (struct sockaddr *)&to6, sizeof(to6)) == -1 &&
        errno == EMSGSIZE);
  CHECK(sendto(dual, big, MAX_IPV6_PAYLOAD, 0, (struct sockaddr *)&to6, sizeof(to6)) ==
        MAX_IPV6_PAYLOAD);
  CHECK(recv(server6, big, sizeof(big), MSG_TRUNC) == MAX_IPV6_PAYLOAD);
  struct in6_addr mapped;
  CHECK(inet_pton(AF_INET6, "::ffff:127.0.0.1", &mapped) == 1);
  struct sockaddr_in6 mapped_to = address6(&mapped, port_of(server));
  CHECK(sendto(dual, big, MAX_IPV4_PAYLOAD + 1, 0, (struct sockaddr *)&mapped_to,
               sizeof(mapped_to)) == -1 &&
        errno == EMSGSIZE);
  CHECK(sendto(dual, big, MAX_IPV4_PAYLOAD, 0, (struct sockaddr *)&mapped_to, sizeof(mapped_to)) ==
        MAX_IPV4_PAYLOAD);
  CHECK(recv(server, big, sizeof(big), MSG_TRUNC) == MAX_IPV4_PAYLOAD);
  CHECK(close(dual) == 0);
  CHECK(close(server6) == 0);

  // A full receive buffer drops whole datagrams; the sender never sees an error. Each
  // 1,000-byte record is charged with its 24-byte header, so 4,096 bytes hold four.
  int rcvbuf = 4096;
  CHECK(setsockopt(server, SOL_SOCKET, SO_RCVBUF, &rcvbuf, sizeof(rcvbuf)) == 0);
  for (int i = 0; i < 8; i++)
    CHECK(sendto(client, big, 1000, 0, (struct sockaddr *)&to, sizeof(to)) == 1000);
  int received = 0;
  while (recv(server, big, sizeof(big), MSG_DONTWAIT) == 1000)
    received++;
  CHECK(errno == EAGAIN && received == 4);
  CHECK(close(client) == 0);
  CHECK(close(server) == 0);
}

static void test_stream_regressions(void) {
  int pair[2];
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  CHECK(send(pair[0], "stream", 6, 0) == 6);
  char buf[8];
  CHECK(recv(pair[1], buf, sizeof(buf), MSG_TRUNC) == -1 && errno == EOPNOTSUPP);
  struct sockaddr_storage from;
  socklen_t from_len = sizeof(from);
  CHECK(recvfrom(pair[1], buf, 3, 0, (struct sockaddr *)&from, &from_len) == 3);
  // A stream socket's source is its connected peer, as getpeername() reports it.
  struct sockaddr_storage peer;
  socklen_t peer_len = sizeof(peer);
  CHECK(getpeername(pair[1], (struct sockaddr *)&peer, &peer_len) == 0);
  CHECK(from_len == peer_len && memcmp(&from, &peer, peer_len) == 0);
  CHECK(recv(pair[1], buf, sizeof(buf), 0) == 3 && memcmp(buf, "eam", 3) == 0);
  CHECK(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair) == -1 && errno == EOPNOTSUPP);
  CHECK(socket(AF_UNIX, SOCK_DGRAM, 0) == -1 && errno == EOPNOTSUPP);
}

static void test_spawn_inheritance(const char *self) {
  int inherited = udp4_bound(0);
  int parent = udp4_bound(0);
  char fd_arg[16], port_arg[16];
  snprintf(fd_arg, sizeof(fd_arg), "%d", inherited);
  snprintf(port_arg, sizeof(port_arg), "%u", (unsigned)ntohs(port_of(parent)));
  // Queued before the spawn: the child takes it from the inherited socket.
  send4(parent, port_of(inherited), "before spawn");
  char *argv[] = {(char *)self, (char *)"--child", fd_arg, port_arg, NULL};
  pid_t pid = -1;
  CHECK(posix_spawn(&pid, self, NULL, NULL, argv, environ) == 0);
  char buf[32];
  struct sockaddr_in from;
  socklen_t from_len = sizeof(from);
  CHECK(recvfrom(parent, buf, sizeof(buf), 0, (struct sockaddr *)&from, &from_len) == 10);
  CHECK(memcmp(buf, "from child", 10) == 0 && from.sin_port == port_of(inherited));
  int status = 0;
  CHECK(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  CHECK(close(inherited) == 0);
  CHECK(close(parent) == 0);
}

/** Every vector below points here; the pattern lets the stream check catch reordering. */
static unsigned char gather_source[1 << 16];

static void read_exactly(int fd, unsigned char *out, size_t len) {
  size_t got = 0;
  while (got < len) {
    ssize_t n = recv(fd, out + got, len - got, 0);
    CHECK(n > 0);
    got += (size_t)n;
  }
}

// A datagram larger than any UDP payload fails before sendmsg() gathers it, so
// it allocates nothing. A stream moves the same vectors whole and ignores a
// destination it cannot parse, as TCP does; the checks every socket makes on
// the address still apply.
static void test_oversized_and_stream_destinations(void) {
  for (size_t i = 0; i < sizeof(gather_source); i++)
    gather_source[i] = (unsigned char)(i * 7);
  static struct iovec many[IOV_MAX];
  for (int i = 0; i < IOV_MAX; i++) {
    many[i].iov_base = gather_source;
    many[i].iov_len = sizeof(gather_source);
  }
  int udp = udp4_bound(0);
  struct sockaddr_in to = loopback4(port_of(udp));
  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_name = &to;
  msg.msg_namelen = sizeof(to);
  msg.msg_iov = many;
  msg.msg_iovlen = IOV_MAX;
  size_t pages = __builtin_wasm_memory_size(0);
  CHECK(sendmsg(udp, &msg, 0) == -1 && errno == EMSGSIZE);
  msg.msg_iovlen = 2;
  CHECK(sendmsg(udp, &msg, 0) == -1 && errno == EMSGSIZE);
  CHECK(__builtin_wasm_memory_size(0) == pages);
  CHECK(close(udp) == 0);

  int listener = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(listener >= 0);
  struct sockaddr_in any = loopback4(0);
  CHECK(bind(listener, (struct sockaddr *)&any, sizeof(any)) == 0);
  CHECK(listen(listener, 1) == 0);
  int client = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(client >= 0);
  struct sockaddr_in at = loopback4(port_of(listener));
  CHECK(connect(client, (struct sockaddr *)&at, sizeof(at)) == 0);
  int server = accept(listener, NULL, NULL);
  CHECK(server >= 0);
  struct sockaddr unspec;
  memset(&unspec, 0, sizeof(unspec));
  unspec.sa_family = AF_UNSPEC;
  msg.msg_name = &unspec;
  msg.msg_namelen = sizeof(unspec);
  const size_t total = 2 * sizeof(gather_source);
  CHECK(sendmsg(client, &msg, 0) == (ssize_t)total);
  static unsigned char back[2 * sizeof(gather_source)];
  read_exactly(server, back, total);
  CHECK(memcmp(back, gather_source, sizeof(gather_source)) == 0);
  CHECK(memcmp(back + sizeof(gather_source), gather_source, sizeof(gather_source)) == 0);
  CHECK(sendto(client, "x", 1, 0, &unspec, sizeof(unspec)) == 1);
  CHECK(recv(server, back, 1, 0) == 1 && back[0] == 'x');
  struct sockaddr_storage oversized;
  memset(&oversized, 0, sizeof(oversized));
  CHECK(sendto(client, "x", 1, 0, (struct sockaddr *)&oversized, sizeof(oversized) + 1) == -1 &&
        errno == EINVAL);
  CHECK(close(server) == 0);
  CHECK(close(client) == 0);
  CHECK(close(listener) == 0);
}

static int run_child(int fd, unsigned port) {
  char buf[32];
  CHECK(recv(fd, buf, sizeof(buf), 0) == 12 && memcmp(buf, "before spawn", 12) == 0);
  send4(fd, htons((in_port_t)port), "from child");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 4 && strcmp(argv[1], "--child") == 0)
    return run_child(atoi(argv[2]), (unsigned)atoi(argv[3]));
  test_echo();
  test_flag_matrix();
  test_nonblocking_poll();
  test_connect_filter_unspec();
  test_dual_stack_and_conflicts();
  test_limits();
  test_stream_regressions();
  test_oversized_and_stream_destinations();
  test_spawn_inheritance(argv[0]);
  puts("libc-udp: ok");
  return 0;
}
