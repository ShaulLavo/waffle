#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/un.h>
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

_Static_assert(AF_LOCAL == AF_UNIX && PF_UNIX == AF_UNIX && PF_LOCAL == AF_UNIX,
               "AF_LOCAL / PF_UNIX macros");
_Static_assert(sizeof(struct sockaddr_storage) == 128,
               "sockaddr_storage must be 128 bytes");
_Static_assert(sizeof(((struct sockaddr_un *)0)->sun_path) == 108,
               "sockaddr_un.sun_path must be 108 bytes");

extern void *__real_malloc(size_t n);
extern void __real_free(void *p);

#define TRACKED_LARGE_CAP 16
static void *tracked_large_ptrs[TRACKED_LARGE_CAP];
static volatile sig_atomic_t live_large_allocs = 0;
static volatile sig_atomic_t total_large_allocs = 0;

void *__wrap_malloc(size_t n) {
  void *p = __real_malloc(n);
  if (p != NULL && n >= 4096u) {
    for (int i = 0; i < TRACKED_LARGE_CAP; i++) {
      if (tracked_large_ptrs[i] == NULL) {
        tracked_large_ptrs[i] = p;
        live_large_allocs += 1;
        total_large_allocs += 1;
        break;
      }
    }
  }
  return p;
}

void __wrap_free(void *p) {
  if (p != NULL) {
    for (int i = 0; i < TRACKED_LARGE_CAP; i++) {
      if (tracked_large_ptrs[i] == p) {
        tracked_large_ptrs[i] = NULL;
        live_large_allocs -= 1;
        break;
      }
    }
  }
  __real_free(p);
}

static volatile sig_atomic_t sigpipe_caught = 0;
static volatile sig_atomic_t sigpipe_live_large_allocs = -1;
static void on_sigpipe(int sig) {
  if (sig == SIGPIPE) {
    sigpipe_caught += 1;
    sigpipe_live_large_allocs = live_large_allocs;
    errno = ENOENT;
  }
}

static volatile sig_atomic_t sigusr1_caught = 0;
static volatile sig_atomic_t sigusr1_live_large_allocs = -1;
static void on_sigusr1(int sig) {
  if (sig == SIGUSR1) {
    sigusr1_caught += 1;
    sigusr1_live_large_allocs = live_large_allocs;
    errno = ENOENT;
  }
}

static void recv_exact(int fd, void *buf, size_t len) {
  uint8_t *p = (uint8_t *)buf;
  size_t got = 0;
  while (got < len) {
    struct pollfd pfd = {.fd = fd, .events = POLLIN, .revents = 0};
    int pr = poll(&pfd, 1, 5000);
    CHECK(pr == 1);
    ssize_t n = recv(fd, p + got, len - got, 0);
    if (n < 0 && (errno == EAGAIN || errno == EINTR))
      continue;
    CHECK(n > 0);
    got += (size_t)n;
  }
}

static void send_exact(int fd, const void *buf, size_t len) {
  const uint8_t *p = (const uint8_t *)buf;
  size_t sent = 0;
  while (sent < len) {
    ssize_t n = send(fd, p + sent, len - sent, MSG_NOSIGNAL);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) {
      struct pollfd pfd = {.fd = fd, .events = POLLOUT, .revents = 0};
      CHECK(poll(&pfd, 1, 5000) == 1);
      continue;
    }
    CHECK(n > 0);
    sent += (size_t)n;
  }
}

static void test_tcp_ipv4(void) {
  int srv = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(srv >= 0);

  // Unconnected zero-length recv returns ENOTCONN immediately.
  char dummy = 0;
  errno = 0;
  CHECK(recv(srv, &dummy, 0, 0) == -1 && errno == ENOTCONN);

  int val = 0;
  socklen_t vlen = sizeof(val);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_TYPE, &val, &vlen) == 0);
  CHECK(vlen == sizeof(int) && val == SOCK_STREAM);
  // Truncated getsockopt reports bytes actually copied (POSIX getsockopt).
  uint8_t trunc_type = 0xff;
  socklen_t tlen = 1;
  CHECK(getsockopt(srv, SOL_SOCKET, SO_TYPE, &trunc_type, &tlen) == 0);
  CHECK(tlen == 1 && trunc_type == (uint8_t)(SOCK_STREAM & 0xff));
  uint8_t trunc_dom = 0xff;
  socklen_t dlen = 1;
  CHECK(getsockopt(srv, SOL_SOCKET, SO_DOMAIN, &trunc_dom, &dlen) == 0);
  CHECK(dlen == 1 && trunc_dom == (uint8_t)(AF_INET & 0xff));
  socklen_t zlen = 0;
  CHECK(getsockopt(srv, SOL_SOCKET, SO_TYPE, NULL, &zlen) == 0 && zlen == 0);
  zlen = 0;
  CHECK(getsockopt(srv, SOL_SOCKET, SO_DOMAIN, NULL, &zlen) == 0 && zlen == 0);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_DOMAIN, &val, &vlen) == 0 &&
        val == AF_INET);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_PROTOCOL, &val, &vlen) == 0 &&
        val == IPPROTO_TCP);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_ACCEPTCONN, &val, &vlen) == 0 &&
        val == 0);

  int one = 1;
  CHECK(setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)) == 0);
  CHECK(setsockopt(srv, SOL_TCP, TCP_NODELAY, &one, sizeof(one)) == 0);
  CHECK(getsockopt(srv, SOL_TCP, TCP_NODELAY, &val, &vlen) == 0 && val == 1);

  int rcvbuf = 65536;
  CHECK(setsockopt(srv, SOL_SOCKET, SO_RCVBUF, &rcvbuf, sizeof(rcvbuf)) == 0);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_RCVBUF, &val, &vlen) == 0 &&
        val == 65536);

  struct linger lg = {.l_onoff = 1, .l_linger = 5};
  CHECK(setsockopt(srv, SOL_SOCKET, SO_LINGER, &lg, sizeof(lg)) == 0);
  struct linger lg_out = {0, 0};
  socklen_t lglen = sizeof(lg_out);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_LINGER, &lg_out, &lglen) == 0);
  CHECK(lglen == sizeof(lg_out) && lg_out.l_onoff == 1 && lg_out.l_linger == 5);

  struct timeval tv = {.tv_sec = 0, .tv_usec = 250000};
  CHECK(setsockopt(srv, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) == 0);
  struct timeval tv_out = {0, 0};
  socklen_t tvlen = sizeof(tv_out);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_RCVTIMEO, &tv_out, &tvlen) == 0);
  CHECK(tvlen == sizeof(tv_out) && tv_out.tv_sec == 0 &&
        tv_out.tv_usec == 250000);

  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons(0);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  CHECK(bind(srv, (struct sockaddr *)&addr, sizeof(addr)) == 0);

  // Truncated getsockname writes full required length.
  struct sockaddr_in small_name;
  memset(&small_name, 0, sizeof(small_name));
  socklen_t small_len = 4;
  CHECK(getsockname(srv, (struct sockaddr *)&small_name, &small_len) == 0);
  CHECK(small_len == sizeof(struct sockaddr_in));
  CHECK(small_name.sin_family == AF_INET);

  struct sockaddr_in bound;
  socklen_t blen = sizeof(bound);
  CHECK(getsockname(srv, (struct sockaddr *)&bound, &blen) == 0);
  CHECK(bound.sin_family == AF_INET && ntohs(bound.sin_port) != 0);

  CHECK(listen(srv, 8) == 0);
  CHECK(getsockopt(srv, SOL_SOCKET, SO_ACCEPTCONN, &val, &vlen) == 0 &&
        val == 1);

  int cli = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  CHECK(cli >= 0);
  CHECK(connect(cli, (struct sockaddr *)&bound, sizeof(bound)) == 0);

  struct sockaddr_storage peer_st;
  socklen_t plen = sizeof(peer_st);
  int acc = accept4(srv, (struct sockaddr *)&peer_st, &plen,
                    SOCK_NONBLOCK | SOCK_CLOEXEC);
  CHECK(acc >= 0);
  CHECK(peer_st.ss_family == AF_INET);
  CHECK((fcntl(acc, F_GETFL) & O_NONBLOCK) != 0);
  CHECK((fcntl(acc, F_GETFD) & FD_CLOEXEC) != 0);

  struct sockaddr_in peer_in;
  socklen_t peer_in_len = sizeof(peer_in);
  CHECK(getpeername(cli, (struct sockaddr *)&peer_in, &peer_in_len) == 0);
  CHECK(peer_in.sin_family == AF_INET && peer_in.sin_port == bound.sin_port);

  // Zero-length recv returns 0 immediately on empty connected socket.
  CHECK(recv(acc, &dummy, 0, 0) == 0);
  CHECK(recv(cli, &dummy, 0, MSG_DONTWAIT | MSG_WAITALL) == 0);

  const char *msg = "hello-ipv4";
  CHECK(send(cli, msg, 10, 0) == 10);

  char buf[32];
  CHECK(recv(acc, buf, 10, MSG_PEEK) == 10);
  CHECK(memcmp(buf, msg, 10) == 0);
  CHECK(recv(acc, buf, 10, MSG_DONTWAIT | MSG_WAITALL) == 10);
  CHECK(memcmp(buf, msg, 10) == 0);

  CHECK(shutdown(cli, SHUT_WR) == 0);
  CHECK(recv(acc, buf, sizeof(buf), 0) == 0);

  CHECK(close(acc) == 0);
  CHECK(close(cli) == 0);
  CHECK(close(srv) == 0);
}

static void test_tcp_ipv6(void) {
  int srv = socket(AF_INET6, SOCK_STREAM, 0);
  CHECK(srv >= 0);

  int one = 1;
  CHECK(setsockopt(srv, SOL_IPV6, IPV6_V6ONLY, &one, sizeof(one)) == 0);
  int v6only = 0;
  socklen_t len = sizeof(v6only);
  CHECK(getsockopt(srv, SOL_IPV6, IPV6_V6ONLY, &v6only, &len) == 0 &&
        v6only == 1);

  struct sockaddr_in6 addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin6_family = AF_INET6;
  addr.sin6_port = htons(0);
  addr.sin6_addr = in6addr_loopback;
  CHECK(bind(srv, (struct sockaddr *)&addr, sizeof(addr)) == 0);

  // IPV6_V6ONLY after bind must fail with EINVAL.
  int zero = 0;
  errno = 0;
  CHECK(setsockopt(srv, SOL_IPV6, IPV6_V6ONLY, &zero, sizeof(zero)) == -1 &&
        errno == EINVAL);

  struct sockaddr_in6 bound;
  socklen_t blen = sizeof(bound);
  CHECK(getsockname(srv, (struct sockaddr *)&bound, &blen) == 0);
  CHECK(bound.sin6_family == AF_INET6 && ntohs(bound.sin6_port) != 0);
  CHECK(listen(srv, 4) == 0);

  int cli = socket(AF_INET6, SOCK_STREAM, 0);
  CHECK(cli >= 0);
  CHECK(connect(cli, (struct sockaddr *)&bound, sizeof(bound)) == 0);

  struct sockaddr_in6 peer;
  socklen_t plen = sizeof(peer);
  int acc = accept(srv, (struct sockaddr *)&peer, &plen);
  CHECK(acc >= 0);
  CHECK(peer.sin6_family == AF_INET6 && IN6_IS_ADDR_LOOPBACK(&peer.sin6_addr));

  CHECK(send(cli, "v6", 2, 0) == 2);
  char buf[4] = {0};
  CHECK(recv(acc, buf, 2, MSG_WAITALL) == 2 && memcmp(buf, "v6", 2) == 0);

  CHECK(close(acc) == 0);
  CHECK(close(cli) == 0);
  CHECK(close(srv) == 0);
}

static void test_unix_pathname_and_abstract(void) {
  const char *path = "/waffle-libc-unix.sock";
  unlink(path);

  int srv = socket(AF_UNIX, SOCK_STREAM, 0);
  CHECK(srv >= 0);
  struct sockaddr_un sun;
  memset(&sun, 0, sizeof(sun));
  sun.sun_family = AF_UNIX;
  strcpy(sun.sun_path, path);
  CHECK(bind(srv, (struct sockaddr *)&sun, sizeof(sun)) == 0);

  struct sockaddr_un got;
  memset(&got, 0, sizeof(got));
  socklen_t glen = sizeof(got);
  CHECK(getsockname(srv, (struct sockaddr *)&got, &glen) == 0);
  CHECK(got.sun_family == AF_UNIX && strcmp(got.sun_path, path) == 0);
  CHECK(listen(srv, 4) == 0);

  int cli = socket(AF_UNIX, SOCK_STREAM, 0);
  CHECK(cli >= 0);
  CHECK(connect(cli, (struct sockaddr *)&sun, sizeof(sun)) == 0);
  int acc = accept(srv, NULL, NULL);
  CHECK(acc >= 0);
  CHECK(send(cli, "unix-path", 9, 0) == 9);
  char buf[16] = {0};
  CHECK(recv(acc, buf, 9, MSG_WAITALL) == 9 &&
        memcmp(buf, "unix-path", 9) == 0);
  CHECK(close(acc) == 0);
  CHECK(close(cli) == 0);
  CHECK(close(srv) == 0);
  CHECK(unlink(path) == 0);

  // Abstract AF_LOCAL socket with embedded NUL byte.
  int asrv = socket(AF_LOCAL, SOCK_STREAM, 0);
  CHECK(asrv >= 0);
  struct sockaddr_un asun;
  memset(&asun, 0, sizeof(asun));
  asun.sun_family = AF_LOCAL;
  const char aname[11] = {'\0', 'w', 'a', 'f', 'f', 'l', 'e', '\0', 'a', 'b', 's'};
  memcpy(asun.sun_path, aname, sizeof(aname));
  socklen_t alen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + sizeof(aname));
  CHECK(bind(asrv, (struct sockaddr *)&asun, alen) == 0);

  struct sockaddr_un agot;
  memset(&agot, 0xff, sizeof(agot));
  socklen_t aglen = sizeof(agot);
  CHECK(getsockname(asrv, (struct sockaddr *)&agot, &aglen) == 0);
  CHECK(aglen == alen && agot.sun_family == AF_UNIX &&
        memcmp(agot.sun_path, aname, sizeof(aname)) == 0);
  CHECK(listen(asrv, 4) == 0);

  int acli = socket(AF_LOCAL, SOCK_STREAM, 0);
  CHECK(acli >= 0);
  CHECK(connect(acli, (struct sockaddr *)&asun, alen) == 0);
  int aacc = accept(asrv, NULL, NULL);
  CHECK(aacc >= 0);
  CHECK(send(acli, "abs", 3, 0) == 3);
  CHECK(recv(aacc, buf, 3, MSG_WAITALL) == 3 && memcmp(buf, "abs", 3) == 0);
  CHECK(close(aacc) == 0);
  CHECK(close(acli) == 0);
  CHECK(close(asrv) == 0);
}

static void test_socketpair_and_msg_io(void) {
  int sv[2] = {-1, -1};
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);

  // Multi-iov sendmsg + multi-iov recvmsg (MSG_PEEK then consume).
  char p1[] = "hel";
  char p2[] = "lo-";
  char p3[] = "world";
  struct iovec siov[3] = {
      {.iov_base = p1, .iov_len = 3},
      {.iov_base = p2, .iov_len = 3},
      {.iov_base = p3, .iov_len = 5},
  };
  struct msghdr smsg;
  memset(&smsg, 0, sizeof(smsg));
  smsg.msg_iov = siov;
  smsg.msg_iovlen = 3;
  CHECK(sendmsg(sv[0], &smsg, 0) == 11);

  char r1[5] = {0};
  char r2[6] = {0};
  struct iovec riov[2] = {
      {.iov_base = r1, .iov_len = 5},
      {.iov_base = r2, .iov_len = 6},
  };
  // recvmsg() on connected SOCK_STREAM must ignore msg_name and msg_namelen.
  uint8_t name_sentinel[32];
  memset(name_sentinel, 0xa5, sizeof(name_sentinel));
  struct msghdr rmsg;
  memset(&rmsg, 0, sizeof(rmsg));
  rmsg.msg_name = name_sentinel;
  rmsg.msg_namelen = 17;
  rmsg.msg_iov = riov;
  rmsg.msg_iovlen = 2;
  rmsg.msg_flags = 0x55;
  CHECK(recvmsg(sv[1], &rmsg, MSG_PEEK) == 11);
  CHECK(rmsg.msg_flags == 0);
  CHECK(rmsg.msg_namelen == 17);
  for (size_t i = 0; i < sizeof(name_sentinel); i++)
    CHECK(name_sentinel[i] == 0xa5);
  CHECK(memcmp(r1, "hello", 5) == 0 && memcmp(r2, "-world", 6) == 0);

  // Also check single-iov recvmsg() leaves msg_name/msg_namelen untouched.
  char single_buf[11] = {0};
  struct iovec single_iov = {.iov_base = single_buf, .iov_len = sizeof(single_buf)};
  struct msghdr single_msg;
  memset(&single_msg, 0, sizeof(single_msg));
  single_msg.msg_name = name_sentinel;
  single_msg.msg_namelen = 19;
  single_msg.msg_iov = &single_iov;
  single_msg.msg_iovlen = 1;
  single_msg.msg_flags = 0x33;
  CHECK(recvmsg(sv[1], &single_msg, MSG_PEEK) == 11);
  CHECK(single_msg.msg_flags == 0);
  CHECK(single_msg.msg_namelen == 19);
  for (size_t i = 0; i < sizeof(name_sentinel); i++)
    CHECK(name_sentinel[i] == 0xa5);
  CHECK(memcmp(single_buf, "hello-world", 11) == 0);

  memset(r1, 0, sizeof(r1));
  memset(r2, 0, sizeof(r2));
  CHECK(recvmsg(sv[1], &rmsg, 0) == 11);
  CHECK(rmsg.msg_namelen == 17);
  CHECK(memcmp(r1, "hello", 5) == 0 && memcmp(r2, "-world", 6) == 0);

  // Ancillary control data must be rejected with EOPNOTSUPP.
  char ctrl[16] = {0};
  smsg.msg_control = ctrl;
  smsg.msg_controllen = sizeof(ctrl);
  errno = 0;
  CHECK(sendmsg(sv[0], &smsg, 0) == -1 && errno == EOPNOTSUPP);
  rmsg.msg_control = ctrl;
  rmsg.msg_controllen = sizeof(ctrl);
  errno = 0;
  CHECK(recvmsg(sv[1], &rmsg, 0) == -1 && errno == EOPNOTSUPP);

  // IOV_MAX + 1 vectors -> EMSGSIZE; oversized single or multi iovec -> EINVAL;
  // all with zero transfer.
  CHECK(send(sv[0], "keep", 4, 0) == 4);
  struct iovec too_many[IOV_MAX + 1];
  char one_byte = 'Z';
  for (int i = 0; i < IOV_MAX + 1; i++) {
    too_many[i].iov_base = &one_byte;
    too_many[i].iov_len = 1;
  }
  struct msghdr big_msg;
  memset(&big_msg, 0, sizeof(big_msg));
  big_msg.msg_iov = too_many;
  big_msg.msg_iovlen = IOV_MAX + 1;
  errno = 0;
  CHECK(sendmsg(sv[0], &big_msg, 0) == -1 && errno == EMSGSIZE);
  errno = 0;
  CHECK(recvmsg(sv[1], &big_msg, 0) == -1 && errno == EMSGSIZE);

  struct iovec huge_one = {.iov_base = &one_byte, .iov_len = (size_t)SSIZE_MAX + 1u};
  struct msghdr huge_msg;
  memset(&huge_msg, 0, sizeof(huge_msg));
  huge_msg.msg_iov = &huge_one;
  huge_msg.msg_iovlen = 1;
  errno = 0;
  CHECK(sendmsg(sv[0], &huge_msg, 0) == -1 && errno == EINVAL);
  errno = 0;
  CHECK(recvmsg(sv[1], &huge_msg, 0) == -1 && errno == EINVAL);

  struct iovec huge_two[2] = {
      {.iov_base = &one_byte, .iov_len = (size_t)SSIZE_MAX},
      {.iov_base = &one_byte, .iov_len = 1},
  };
  huge_msg.msg_iov = huge_two;
  huge_msg.msg_iovlen = 2;
  errno = 0;
  CHECK(sendmsg(sv[0], &huge_msg, 0) == -1 && errno == EINVAL);
  errno = 0;
  CHECK(recvmsg(sv[1], &huge_msg, 0) == -1 && errno == EINVAL);

  char keep_buf[8] = {0};
  CHECK(recv(sv[1], keep_buf, sizeof(keep_buf), MSG_DONTWAIT) == 4);
  CHECK(memcmp(keep_buf, "keep", 4) == 0);
  errno = 0;
  CHECK(recv(sv[1], keep_buf, sizeof(keep_buf), MSG_DONTWAIT) == -1 &&
        errno == EAGAIN);

  // sendto / recvfrom round-trip.
  CHECK(sendto(sv[0], "pair", 4, 0, NULL, 0) == 4);
  char b[8] = {0};
  struct sockaddr_storage src;
  socklen_t slen = sizeof(src);
  CHECK(recvfrom(sv[1], b, 4, 0, (struct sockaddr *)&src, &slen) == 4);
  CHECK(memcmp(b, "pair", 4) == 0 && src.ss_family == AF_UNIX);

  CHECK(close(sv[0]) == 0);
  CHECK(close(sv[1]) == 0);
}

static void test_nonblocking_connect_and_so_error(void) {
  // Refused non-blocking loopback connect to an unbound port.
  int probe = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(probe >= 0);
  struct sockaddr_in unused;
  memset(&unused, 0, sizeof(unused));
  unused.sin_family = AF_INET;
  unused.sin_port = htons(0);
  unused.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  CHECK(bind(probe, (struct sockaddr *)&unused, sizeof(unused)) == 0);
  socklen_t ulen = sizeof(unused);
  CHECK(getsockname(probe, (struct sockaddr *)&unused, &ulen) == 0);
  CHECK(close(probe) == 0);

  int cli = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  CHECK(cli >= 0);
  int rc = connect(cli, (struct sockaddr *)&unused, sizeof(unused));
  CHECK(rc == -1);
  if (errno == EINPROGRESS) {
    struct pollfd pfd = {.fd = cli, .events = POLLOUT, .revents = 0};
    CHECK(poll(&pfd, 1, 5000) == 1);
    int so_err = 0;
    socklen_t elen = sizeof(so_err);
    CHECK(getsockopt(cli, SOL_SOCKET, SO_ERROR, &so_err, &elen) == 0);
    CHECK(so_err == ECONNREFUSED);
    // Second SO_ERROR read must be atomically cleared to 0.
    CHECK(getsockopt(cli, SOL_SOCKET, SO_ERROR, &so_err, &elen) == 0);
    CHECK(so_err == 0);
  } else {
    CHECK(errno == ECONNREFUSED);
  }
  CHECK(close(cli) == 0);

  // Successful non-blocking connect + poll(POLLOUT) + SO_ERROR == 0.
  int srv = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(srv >= 0);
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons(0);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  CHECK(bind(srv, (struct sockaddr *)&addr, sizeof(addr)) == 0);
  socklen_t alen = sizeof(addr);
  CHECK(getsockname(srv, (struct sockaddr *)&addr, &alen) == 0);
  CHECK(listen(srv, 4) == 0);

  int ok = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  CHECK(ok >= 0);
  rc = connect(ok, (struct sockaddr *)&addr, sizeof(addr));
  if (rc == -1) {
    CHECK(errno == EINPROGRESS);
    struct pollfd pfd = {.fd = ok, .events = POLLOUT, .revents = 0};
    CHECK(poll(&pfd, 1, 5000) == 1);
  }
  int so_err = -1;
  socklen_t elen = sizeof(so_err);
  CHECK(getsockopt(ok, SOL_SOCKET, SO_ERROR, &so_err, &elen) == 0 &&
        so_err == 0);

  int acc = accept(srv, NULL, NULL);
  CHECK(acc >= 0);
  CHECK(close(acc) == 0);
  CHECK(close(ok) == 0);
  CHECK(close(srv) == 0);
}

static void test_msg_nosignal_and_sigpipe(const char *self_path) {
  int sv[2] = {-1, -1};
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  CHECK(close(sv[1]) == 0);

  // MSG_NOSIGNAL suppresses SIGPIPE even under default disposition.
  errno = 0;
  CHECK(send(sv[0], "x", 1, MSG_NOSIGNAL) == -1 && errno == EPIPE);

  // Handled SIGPIPE delivers handler IMMEDIATELY inside send(), write(), writev(),
  // and heap-buffered >4 KiB sendmsg(), preserving errno == EPIPE even though
  // on_sigpipe clobbers errno.
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_sigpipe;
  struct sigaction old_sa;
  CHECK(sigaction(SIGPIPE, &sa, &old_sa) == 0);
  sigpipe_caught = 0;
  errno = 0;
  CHECK(send(sv[0], "x", 1, 0) == -1 && errno == EPIPE);
  CHECK(sigpipe_caught == 1);

  sigpipe_caught = 0;
  errno = 0;
  CHECK(write(sv[0], "w", 1) == -1 && errno == EPIPE);
  CHECK(sigpipe_caught == 1);

  char wv1[] = "w";
  char wv2[] = "v";
  struct iovec wiov[2] = {
      {.iov_base = wv1, .iov_len = 1},
      {.iov_base = wv2, .iov_len = 1},
  };
  sigpipe_caught = 0;
  errno = 0;
  CHECK(writev(sv[0], wiov, 2) == -1 && errno == EPIPE);
  CHECK(sigpipe_caught == 1);

  static char big_a[3000];
  static char big_b[3000];
  struct iovec big_iov[2] = {
      {.iov_base = big_a, .iov_len = sizeof(big_a)},
      {.iov_base = big_b, .iov_len = sizeof(big_b)},
  };
  struct msghdr big_smsg;
  memset(&big_smsg, 0, sizeof(big_smsg));
  big_smsg.msg_iov = big_iov;
  big_smsg.msg_iovlen = 2;
  sig_atomic_t allocs_before = total_large_allocs;
  CHECK(live_large_allocs == 0);
  sigpipe_caught = 0;
  sigpipe_live_large_allocs = -1;
  errno = 0;
  CHECK(sendmsg(sv[0], &big_smsg, 0) == -1 && errno == EPIPE);
  CHECK(sigpipe_caught == 1);
  // Proves sendmsg allocated the temp buffer AND freed it BEFORE on_sigpipe ran.
  CHECK(total_large_allocs == allocs_before + 1);
  CHECK(sigpipe_live_large_allocs == 0);
  CHECK(live_large_allocs == 0);

  // MSG_NOSIGNAL must NOT fire the handler.
  sigpipe_caught = 0;
  errno = 0;
  CHECK(send(sv[0], "x", 1, MSG_NOSIGNAL) == -1 && errno == EPIPE);
  CHECK(sigpipe_caught == 0);

  CHECK(sigaction(SIGPIPE, &old_sa, NULL) == 0);
  CHECK(close(sv[0]) == 0);

  // Blocking recv() and heap-buffered >4 KiB recvmsg() interrupted by a handled
  // SIGUSR1 (sent by parent to child) deliver the handler immediately, preserve
  // errno == EINTR, and leave no pending signal for the follow-up recv().
  int rsv[2] = {-1, -1};
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, rsv) == 0);
  char fd_arg[16];
  snprintf(fd_arg, sizeof(fd_arg), "%d", rsv[1]);
  char *sig_argv[] = {(char *)self_path, (char *)"--signal-child", fd_arg,
                      NULL};
  pid_t sig_pid = -1;
  CHECK(posix_spawn(&sig_pid, self_path, NULL, NULL, sig_argv, environ) == 0);
  CHECK(close(rsv[1]) == 0);

  // Handshake with zero sleeps:
  // 1) Blocking recv() interrupted by SIGUSR1 -> EINTR + immediate handler ('G'/'A'/'K').
  // 2) Heap-buffered >4 KiB recvmsg() interrupted by SIGUSR1 -> freed before handler ('M'/'B'/'Z').
  // 3) Partial MSG_WAITALL recv() interrupted by SIGUSR1 -> returns 2 bytes + handler ('W'/'C'/'Q').
  // 4) Partial MSG_WAITALL >4 KiB recvmsg() -> copies 2 bytes, frees heap buf, then handler ('X'/'D'/'Y').
  char sync = 0;
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'G');
  CHECK(kill(sig_pid, SIGUSR1) == 0);
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'A');
  CHECK(send(rsv[0], "K", 1, MSG_NOSIGNAL) == 1);
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'M');
  CHECK(kill(sig_pid, SIGUSR1) == 0);
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'B');
  CHECK(send(rsv[0], "Z", 1, MSG_NOSIGNAL) == 1);
  // Queue "XY" so child sees POLLIN, then signals 'W' right before MSG_WAITALL recv(6).
  CHECK(send(rsv[0], "XY", 2, MSG_NOSIGNAL) == 2);
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'W');
  CHECK(kill(sig_pid, SIGUSR1) == 0);
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'C');
  CHECK(send(rsv[0], "Q", 1, MSG_NOSIGNAL) == 1);
  // Queue "PQ" for heap-buffered >4 KiB MSG_WAITALL recvmsg().
  CHECK(send(rsv[0], "PQ", 2, MSG_NOSIGNAL) == 2);
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'X');
  CHECK(kill(sig_pid, SIGUSR1) == 0);
  CHECK(recv(rsv[0], &sync, 1, 0) == 1 && sync == 'D');
  CHECK(send(rsv[0], "Y", 1, MSG_NOSIGNAL) == 1);

  int status = 0;
  CHECK(waitpid(sig_pid, &status, 0) == sig_pid);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  CHECK(close(rsv[0]) == 0);
}

static void test_spawn_and_exec_inheritance(const char *self_path) {
  // 1. posix_spawn preserves non-cloexec SOCK_NONBLOCK socket and drops SOCK_CLOEXEC.
  int sv[2] = {-1, -1};
  CHECK(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, sv) == 0);
  int clo = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  CHECK(clo >= 0);

  char fd_arg[16], clo_arg[16];
  snprintf(fd_arg, sizeof(fd_arg), "%d", sv[1]);
  snprintf(clo_arg, sizeof(clo_arg), "%d", clo);
  char *spawn_argv[] = {(char *)self_path, (char *)"--child-spawn", fd_arg,
                        clo_arg, NULL};
  pid_t pid = -1;
  CHECK(posix_spawn(&pid, self_path, NULL, NULL, spawn_argv, environ) == 0);
  CHECK(close(sv[1]) == 0);
  CHECK(close(clo) == 0);

  send_exact(sv[0], "to-spawn", 8);
  char reply[16] = {0};
  recv_exact(sv[0], reply, 10);
  CHECK(memcmp(reply, "from-spawn", 10) == 0);
  int status = 0;
  CHECK(waitpid(pid, &status, 0) == pid);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  CHECK(close(sv[0]) == 0);

  // 2. execve preserves non-cloexec SOCK_NONBLOCK socket and drops SOCK_CLOEXEC.
  CHECK(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, sv) == 0);
  clo = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  CHECK(clo >= 0);
  snprintf(fd_arg, sizeof(fd_arg), "%d", sv[1]);
  snprintf(clo_arg, sizeof(clo_arg), "%d", clo);
  char *exec_argv[] = {(char *)self_path, (char *)"--child-pre-exec", fd_arg,
                       clo_arg, NULL};
  pid = -1;
  CHECK(posix_spawn(&pid, self_path, NULL, NULL, exec_argv, environ) == 0);
  CHECK(close(sv[1]) == 0);
  CHECK(close(clo) == 0);

  send_exact(sv[0], "to-exec!", 8);
  memset(reply, 0, sizeof(reply));
  recv_exact(sv[0], reply, 9);
  CHECK(memcmp(reply, "from-exec", 9) == 0);
  status = 0;
  CHECK(waitpid(pid, &status, 0) == pid);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  CHECK(close(sv[0]) == 0);
}

static int run_child_io(int fd, int clo_fd, const char *expect_msg,
                        const char *send_msg) {
  CHECK((fcntl(fd, F_GETFL) & O_NONBLOCK) != 0);
  errno = 0;
  CHECK(fcntl(clo_fd, F_GETFD) == -1 && errno == EBADF);
  char buf[16] = {0};
  recv_exact(fd, buf, strlen(expect_msg));
  CHECK(memcmp(buf, expect_msg, strlen(expect_msg)) == 0);
  send_exact(fd, send_msg, strlen(send_msg));
  CHECK(close(fd) == 0);
  return 0;
}

static int run_outbound_nonblock_refused(void) {
  int cli = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, IPPROTO_TCP);
  CHECK(cli >= 0);
  struct sockaddr_in dst;
  memset(&dst, 0, sizeof(dst));
  dst.sin_family = AF_INET;
  dst.sin_port = htons(443);
  CHECK(inet_pton(AF_INET, "198.51.100.42", &dst.sin_addr) == 1);
  errno = 0;
  CHECK(connect(cli, (struct sockaddr *)&dst, sizeof(dst)) == -1 &&
        errno == EINPROGRESS);
  struct pollfd pfd = {.fd = cli, .events = POLLOUT, .revents = 0};
  CHECK(poll(&pfd, 1, 5000) == 1);
  int so_err = 0;
  socklen_t elen = sizeof(so_err);
  CHECK(getsockopt(cli, SOL_SOCKET, SO_ERROR, &so_err, &elen) == 0);
  CHECK(elen == sizeof(so_err) && so_err == ECONNREFUSED);
  CHECK(getsockopt(cli, SOL_SOCKET, SO_ERROR, &so_err, &elen) == 0);
  CHECK(so_err == 0);
  CHECK(close(cli) == 0);
  puts("libc-sockets-outbound: ok");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--outbound-nonblock") == 0) {
    return run_outbound_nonblock_refused();
  }
  if (argc == 3 && strcmp(argv[1], "--signal-child") == 0) {
    int fd = atoi(argv[2]);
    struct sigaction usr_sa;
    memset(&usr_sa, 0, sizeof(usr_sa));
    usr_sa.sa_handler = on_sigusr1;
    CHECK(sigaction(SIGUSR1, &usr_sa, NULL) == 0);
    sigusr1_caught = 0;

    CHECK(send(fd, "G", 1, MSG_NOSIGNAL) == 1);
    char byte = 0;
    errno = 0;
    CHECK(recv(fd, &byte, 1, 0) == -1 && errno == EINTR);
    CHECK(sigusr1_caught == 1);

    CHECK(send(fd, "A", 1, MSG_NOSIGNAL) == 1);
    CHECK(recv(fd, &byte, 1, 0) == 1 && byte == 'K');
    CHECK(sigusr1_caught == 1);

    static char rx_a[3000];
    static char rx_b[3000];
    struct iovec rx_iov[2] = {
        {.iov_base = rx_a, .iov_len = sizeof(rx_a)},
        {.iov_base = rx_b, .iov_len = sizeof(rx_b)},
    };
    struct msghdr rx_msg;
    memset(&rx_msg, 0, sizeof(rx_msg));
    rx_msg.msg_iov = rx_iov;
    rx_msg.msg_iovlen = 2;
    sig_atomic_t allocs_before = total_large_allocs;
    CHECK(live_large_allocs == 0);
    sigusr1_live_large_allocs = -1;
    CHECK(send(fd, "M", 1, MSG_NOSIGNAL) == 1);
    errno = 0;
    CHECK(recvmsg(fd, &rx_msg, 0) == -1 && errno == EINTR);
    CHECK(sigusr1_caught == 2);
    // Proves recvmsg allocated the temp buffer AND freed it BEFORE on_sigusr1 ran.
    CHECK(total_large_allocs == allocs_before + 1);
    CHECK(sigusr1_live_large_allocs == 0);
    CHECK(live_large_allocs == 0);

    CHECK(send(fd, "B", 1, MSG_NOSIGNAL) == 1);
    CHECK(recv(fd, &byte, 1, 0) == 1 && byte == 'Z');
    CHECK(sigusr1_caught == 2);

    // Partial MSG_WAITALL recv(): wait until parent's "XY" is queued, then
    // send 'W' and immediately block in recv(..., 6, MSG_WAITALL).
    struct pollfd pfd = {.fd = fd, .events = POLLIN, .revents = 0};
    CHECK(poll(&pfd, 1, 5000) == 1 && (pfd.revents & POLLIN) != 0);
    char partial[8] = {0};
    CHECK(send(fd, "W", 1, MSG_NOSIGNAL) == 1);
    CHECK(recv(fd, partial, 6, MSG_WAITALL) == 2);
    CHECK(memcmp(partial, "XY", 2) == 0);
    CHECK(sigusr1_caught == 3);

    CHECK(send(fd, "C", 1, MSG_NOSIGNAL) == 1);
    CHECK(recv(fd, &byte, 1, 0) == 1 && byte == 'Q');
    CHECK(sigusr1_caught == 3);

    // Partial MSG_WAITALL >4 KiB recvmsg(): copies "PQ", frees heap buffer, then
    // dispatches on_sigusr1 immediately.
    pfd.revents = 0;
    CHECK(poll(&pfd, 1, 5000) == 1 && (pfd.revents & POLLIN) != 0);
    memset(rx_a, 0, 8);
    rx_msg.msg_flags = 0x77;
    allocs_before = total_large_allocs;
    CHECK(live_large_allocs == 0);
    sigusr1_live_large_allocs = -1;
    CHECK(send(fd, "X", 1, MSG_NOSIGNAL) == 1);
    CHECK(recvmsg(fd, &rx_msg, MSG_WAITALL) == 2);
    CHECK(memcmp(rx_a, "PQ", 2) == 0);
    CHECK(rx_msg.msg_flags == 0);
    CHECK(sigusr1_caught == 4);
    CHECK(total_large_allocs == allocs_before + 1);
    CHECK(sigusr1_live_large_allocs == 0);
    CHECK(live_large_allocs == 0);

    CHECK(send(fd, "D", 1, MSG_NOSIGNAL) == 1);
    CHECK(recv(fd, &byte, 1, 0) == 1 && byte == 'Y');
    CHECK(sigusr1_caught == 4);
    CHECK(close(fd) == 0);
    return 0;
  }
  if (argc == 4 && strcmp(argv[1], "--child-spawn") == 0) {
    return run_child_io(atoi(argv[2]), atoi(argv[3]), "to-spawn", "from-spawn");
  }
  if (argc == 4 && strcmp(argv[1], "--child-pre-exec") == 0) {
    int fd = atoi(argv[2]);
    // Open a fresh SOCK_CLOEXEC socket in the pre-exec child so execve drops it too.
    int exec_clo = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    CHECK(exec_clo >= 0);
    char fd_arg[16], clo_arg[16];
    snprintf(fd_arg, sizeof(fd_arg), "%d", fd);
    snprintf(clo_arg, sizeof(clo_arg), "%d", exec_clo);
    char *next_argv[] = {argv[0], (char *)"--child-exec", fd_arg, clo_arg, NULL};
    execve(argv[0], next_argv, environ);
    CHECK(0 && "execve returned");
  }
  if (argc == 4 && strcmp(argv[1], "--child-exec") == 0) {
    return run_child_io(atoi(argv[2]), atoi(argv[3]), "to-exec!", "from-exec");
  }

  test_tcp_ipv4();
  test_tcp_ipv6();
  test_unix_pathname_and_abstract();
  test_socketpair_and_msg_io();
  test_nonblocking_connect_and_so_error();
  test_msg_nosignal_and_sigpipe(argv[0]);
  test_spawn_and_exec_inheritance(argv[0]);

  puts("libc-sockets: ok");
  return 0;
}
