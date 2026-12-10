// A UDP echo through the relay: `libc-udp-relay <name> <address> <port>`. A datagram to the bare
// address goes first, before the process has resolved anything, so it carries no name and the
// relay denies it. getaddrinfo(<name>) then resolves through the kernel forwarder and the relay's
// DNS route, which teaches the process's record that <name> answers <address>. The next datagrams
// carry that name, the relay admits the address, and the echo returns them, the largest IPv4
// payload included. One byte more fails with EMSGSIZE at the sendto, as on Linux, and never
// reaches the relay. The first datagram the socket receives must be the named one.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

enum {
  /* The largest IPv4 UDP payload: 65,535 less the 20-byte IP and 8-byte UDP headers. */
  MAX_PAYLOAD = 65507,
  PATTERN = 251,
  /* How long a reply may take: a lost one fails its check well before the run's deadline. */
  REPLY_TIMEOUT_SECONDS = 10,
};

static unsigned char sent[MAX_PAYLOAD + 1];
static unsigned char got[MAX_PAYLOAD + 1];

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

static void send_to(int fd, const struct sockaddr_in *to, const void *bytes, size_t len) {
  CHECK(sendto(fd, bytes, len, 0, (const struct sockaddr *)to, sizeof *to) == (ssize_t)len);
}

/* Receive one datagram, check that it came from `peer`, and return its length. */
static size_t receive_from(int fd, const struct sockaddr_in *peer) {
  struct sockaddr_in from;
  socklen_t from_len = sizeof from;
  ssize_t n = recvfrom(fd, got, sizeof got, 0, (struct sockaddr *)&from, &from_len);
  CHECK(n >= 0);
  CHECK(from_len == sizeof from && from.sin_family == AF_INET);
  CHECK(from.sin_port == peer->sin_port && from.sin_addr.s_addr == peer->sin_addr.s_addr);
  return (size_t)n;
}

/* The IPv4 address getaddrinfo gives `name`, which must be `want`. */
static void resolve(const char *name, const struct sockaddr_in *want) {
  struct addrinfo hints;
  struct addrinfo *res = NULL;
  memset(&hints, 0, sizeof hints);
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_DGRAM;
  CHECK(getaddrinfo(name, NULL, &hints, &res) == 0 && res != NULL);
  const struct sockaddr_in *found = (const struct sockaddr_in *)res->ai_addr;
  CHECK(found->sin_addr.s_addr == want->sin_addr.s_addr);
  freeaddrinfo(res);
}

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: %s <name> <address> <port>\n", argv[0]);
    return 2;
  }
  struct sockaddr_in peer;
  memset(&peer, 0, sizeof peer);
  peer.sin_family = AF_INET;
  peer.sin_port = htons((unsigned short)atoi(argv[3]));
  CHECK(inet_pton(AF_INET, argv[2], &peer.sin_addr) == 1);

  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(fd >= 0);
  struct timeval timeout = {.tv_sec = REPLY_TIMEOUT_SECONDS};
  CHECK(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout) == 0);
  send_to(fd, &peer, "unnamed", 7);
  resolve(argv[1], &peer);
  send_to(fd, &peer, "named", 5);
  CHECK(receive_from(fd, &peer) == 5 && memcmp(got, "named", 5) == 0);

  for (size_t i = 0; i < MAX_PAYLOAD; i++)
    sent[i] = (unsigned char)(i % PATTERN);
  CHECK(sendto(fd, sent, MAX_PAYLOAD + 1, 0, (const struct sockaddr *)&peer, sizeof peer) == -1 &&
        errno == EMSGSIZE);
  send_to(fd, &peer, sent, MAX_PAYLOAD);
  CHECK(receive_from(fd, &peer) == MAX_PAYLOAD && memcmp(got, sent, MAX_PAYLOAD) == 0);
  CHECK(close(fd) == 0);
  printf("udp-relay: ok\n");
  return 0;
}
