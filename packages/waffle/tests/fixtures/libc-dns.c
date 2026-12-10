// Name resolution through musl's resolver in waffle-sockets.o: it reads /etc/hosts,
// /etc/services and /etc/resolv.conf, which the kernel synthesizes unless a physical file
// replaces them, and speaks DNS over UDP and TCP to the kernel forwarder at 127.0.0.1:53, which
// forwards to the `resolve` egress of the process's record. The test's lab
// zone (tests/dns-lab.ts) serves a.test, v4.test, who.test, mx.test, big.test, medium.test,
// mismatch.test, slow.test and the PTR of 192.0.2.10; every other name is NXDOMAIN.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <arpa/nameser.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <resolv.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

enum {
  DNS_PORT = 53,
  /* The lab's big.test and medium.test TXT sizes. */
  BIG_TEXT = 6000,
  MEDIUM_TEXT = 1500,
  /* A receive buffer smaller than medium.test's EDNS reply. */
  SMALL_ANSWER = 600,
  EDNS_SIZE = 4096,
  OPT_BYTES = 11,
  LETTERS = 26,
  /* machine-id(5): 32 lowercase hexadecimal digits and a newline. */
  MACHINE_ID_DIGITS = 32,
  FILE_BYTES = 4096,
  HTTPS_PORT = 443,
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

static const char *eai_name(int code) {
  switch (code) {
  case 0:
    return "ok";
  case EAI_NONAME:
    return "EAI_NONAME";
  case EAI_AGAIN:
    return "EAI_AGAIN";
  case EAI_FAIL:
    return "EAI_FAIL";
  case EAI_NODATA:
    return "EAI_NODATA";
  case EAI_FAMILY:
    return "EAI_FAMILY";
  case EAI_SYSTEM:
    return "EAI_SYSTEM";
  case EAI_BADFLAGS:
    return "EAI_BADFLAGS";
  default:
    return "EAI_OTHER";
  }
}

/* "addr" or "[addr]" for IPv6 ("[addr%scope]" when scoped), then ":port" when it is not 0. */
static void print_address(const struct sockaddr *sa) {
  char text[INET6_ADDRSTRLEN];
  if (sa->sa_family == AF_INET) {
    const struct sockaddr_in *sin = (const struct sockaddr_in *)sa;
    CHECK(inet_ntop(AF_INET, &sin->sin_addr, text, sizeof text) != NULL);
    printf(" %s", text);
    if (sin->sin_port) printf(":%d", ntohs(sin->sin_port));
    return;
  }
  const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)sa;
  CHECK(sa->sa_family == AF_INET6);
  CHECK(inet_ntop(AF_INET6, &sin6->sin6_addr, text, sizeof text) != NULL);
  printf(" [%s", text);
  if (sin6->sin6_scope_id) printf("%%%u", (unsigned)sin6->sin6_scope_id);
  printf("]");
  if (sin6->sin6_port) printf(":%d", ntohs(sin6->sin6_port));
}

/* One getaddrinfo row: "label: <error>" or "label: addr addr ...". */
static void lookup(const char *label, const char *node, const char *service, int family,
                   int socktype, int flags) {
  struct addrinfo hints;
  memset(&hints, 0, sizeof hints);
  hints.ai_family = family;
  hints.ai_socktype = socktype;
  hints.ai_flags = flags;
  struct addrinfo *list = NULL;
  int rc = getaddrinfo(node, service, &hints, &list);
  printf("%s:", label);
  if (rc != 0) {
    printf(" %s\n", eai_name(rc));
    return;
  }
  for (struct addrinfo *at = list; at; at = at->ai_next) print_address(at->ai_addr);
  printf("\n");
  freeaddrinfo(list);
}

static void reverse(const char *label, const char *address, int flags) {
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof sin);
  sin.sin_family = AF_INET;
  sin.sin_port = htons(DNS_PORT);
  CHECK(inet_pton(AF_INET, address, &sin.sin_addr) == 1);
  char host[NI_MAXHOST];
  char serv[NI_MAXSERV];
  int rc = getnameinfo((struct sockaddr *)&sin, sizeof sin, host, sizeof host, serv, sizeof serv,
                       flags);
  if (rc != 0) {
    printf("%s: %s\n", label, eai_name(rc));
    return;
  }
  printf("%s: %s %s\n", label, host, serv);
}

/* res_query `name` for MX and TXT and print each record. */
static void query_records(const char *name) {
  unsigned char answer[NS_PACKETSZ];
  int len = res_query(name, ns_c_in, ns_t_mx, answer, sizeof answer);
  CHECK(len > 0);
  ns_msg msg;
  ns_rr rr;
  CHECK(ns_initparse(answer, len, &msg) == 0);
  CHECK(ns_msg_count(msg, ns_s_an) == 1);
  CHECK(ns_parserr(&msg, ns_s_an, 0, &rr) == 0);
  char exchange[NS_MAXDNAME];
  const unsigned char *rdata = ns_rr_rdata(rr);
  CHECK(dn_expand(answer, answer + len, rdata + 2, exchange, sizeof exchange) > 0);
  printf("mx: %d %s\n", ns_get16(rdata), exchange);
  len = res_query(name, ns_c_in, ns_t_txt, answer, sizeof answer);
  CHECK(len > 0);
  CHECK(ns_initparse(answer, len, &msg) == 0);
  CHECK(ns_parserr(&msg, ns_s_an, 0, &rr) == 0);
  rdata = ns_rr_rdata(rr);
  printf("txt: %.*s\n", rdata[0], (const char *)rdata + 1);
}

static void host_row(const char *name) {
  struct hostent *entry = gethostbyname(name);
  if (!entry) {
    printf("gethostbyname %s: h_errno %d\n", name, h_errno);
    return;
  }
  char text[INET_ADDRSTRLEN];
  CHECK(entry->h_addrtype == AF_INET);
  CHECK(inet_ntop(AF_INET, entry->h_addr_list[0], text, sizeof text) != NULL);
  printf("gethostbyname %s: %s\n", name, text);
}

static int run_lookup(void) {
  lookup("numeric v4", "192.0.2.1", "80", AF_UNSPEC, SOCK_STREAM, 0);
  lookup("numeric v6", "2001:db8::1", "80", AF_UNSPEC, SOCK_STREAM, 0);
  lookup("passive", NULL, "8080", AF_UNSPEC, SOCK_DGRAM, AI_PASSIVE);
  lookup("numerichost name", "a.test", NULL, AF_UNSPEC, SOCK_STREAM, AI_NUMERICHOST);
  lookup("inet", "a.test", NULL, AF_INET, SOCK_STREAM, 0);
  lookup("inet6", "a.test", NULL, AF_INET6, SOCK_STREAM, 0);
  lookup("unspec", "a.test", NULL, AF_UNSPEC, SOCK_STREAM, 0);
  lookup("addrconfig", "a.test", NULL, AF_UNSPEC, SOCK_STREAM, AI_ADDRCONFIG);
  lookup("no aaaa", "v4.test", NULL, AF_INET6, SOCK_STREAM, 0);
  lookup("nxdomain", "nx.test", NULL, AF_UNSPEC, SOCK_STREAM, 0);
  reverse("ptr", "192.0.2.10", 0);
  reverse("no ptr", "192.0.2.99", 0);
  reverse("no ptr namereqd", "192.0.2.99", NI_NAMEREQD);
  reverse("numeric", "192.0.2.10", NI_NUMERICHOST | NI_NUMERICSERV);
  query_records("mx.test");
  host_row("a.test");
  host_row("nx.test");
  return 0;
}

/* The TXT record's strings, joined; checks the lab's letter pattern and returns its length. */
static int txt_length(const unsigned char *answer, int len) {
  ns_msg msg;
  ns_rr rr;
  CHECK(ns_initparse(answer, len, &msg) == 0);
  CHECK(ns_msg_count(msg, ns_s_an) == 1);
  CHECK(ns_parserr(&msg, ns_s_an, 0, &rr) == 0);
  const unsigned char *at = ns_rr_rdata(rr);
  const unsigned char *end = at + ns_rr_rdlen(rr);
  int total = 0;
  while (at < end) {
    int chunk = *at++;
    for (int i = 0; i < chunk; i++, total++) CHECK(at[i] == 'a' + total % LETTERS);
    at += chunk;
  }
  return total;
}

/* big.test's answer is past every UDP limit: the TC reply sends musl to TCP. */
static int run_big(void) {
  static unsigned char answer[65536];
  int len = res_query("big.test", ns_c_in, ns_t_txt, answer, sizeof answer);
  CHECK(len > BIG_TEXT);
  printf("big: %d\n", txt_length(answer, len));
  return 0;
}

/* A TXT query for `name` with an OPT record advertising 4096 bytes. */
static int edns_query(const char *name, unsigned char *query, int size) {
  int len = res_mkquery(ns_o_query, name, ns_c_in, ns_t_txt, NULL, 0, NULL, query, size);
  CHECK(len > 0 && len + OPT_BYTES <= size);
  const unsigned char opt[OPT_BYTES] = {0, 0, ns_t_opt, EDNS_SIZE >> 8, EDNS_SIZE & 0xff};
  memcpy(query + len, opt, sizeof opt);
  query[11] = 1;
  return len + OPT_BYTES;
}

static struct sockaddr_in forwarder(void) {
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof sin);
  sin.sin_family = AF_INET;
  sin.sin_port = htons(DNS_PORT);
  sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return sin;
}

/*
 * medium.test fits the 4096-byte EDNS reply but not a 600-byte buffer: the receive reports
 * MSG_TRUNC from 127.0.0.1:53, and res_send, seeing it, retries over TCP and returns the full
 * length.
 */
static int run_trunc(void) {
  unsigned char query[512];
  int qlen = edns_query("medium.test", query, sizeof query);
  int fd = socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(fd >= 0);
  struct sockaddr_in to = forwarder();
  CHECK(sendto(fd, query, qlen, 0, (struct sockaddr *)&to, sizeof to) == qlen);
  unsigned char small[SMALL_ANSWER];
  struct sockaddr_in from;
  struct iovec iov = {.iov_base = small, .iov_len = sizeof small};
  struct msghdr mh = {
      .msg_name = &from, .msg_namelen = sizeof from, .msg_iov = &iov, .msg_iovlen = 1};
  CHECK(recvmsg(fd, &mh, 0) == SMALL_ANSWER);
  CHECK(mh.msg_flags & MSG_TRUNC);
  CHECK(mh.msg_namelen == sizeof from && from.sin_family == AF_INET);
  CHECK(from.sin_port == to.sin_port && from.sin_addr.s_addr == to.sin_addr.s_addr);
  CHECK(close(fd) == 0);
  puts("udp: truncated from 127.0.0.1:53");
  static unsigned char answer[SMALL_ANSWER];
  int len = res_send(query, qlen, answer, sizeof answer);
  CHECK(len > SMALL_ANSWER);
  printf("res_send: full length %s\n", len > MEDIUM_TEXT ? "returned" : "lost");
  return 0;
}

/* A dual-stack IPv6 socket asks over v4-mapped IPv4 and hears ::ffff:127.0.0.1:53 answer. */
static int run_mapped(void) {
  unsigned char query[512];
  int qlen = res_mkquery(ns_o_query, "a.test", ns_c_in, ns_t_a, NULL, 0, NULL, query, sizeof query);
  CHECK(qlen > 0);
  int fd = socket(AF_INET6, SOCK_DGRAM, 0);
  CHECK(fd >= 0);
  struct sockaddr_in6 to;
  memset(&to, 0, sizeof to);
  to.sin6_family = AF_INET6;
  to.sin6_port = htons(DNS_PORT);
  CHECK(inet_pton(AF_INET6, "::ffff:127.0.0.1", &to.sin6_addr) == 1);
  CHECK(sendto(fd, query, qlen, 0, (struct sockaddr *)&to, sizeof to) == qlen);
  unsigned char answer[512];
  struct sockaddr_in6 from;
  socklen_t from_len = sizeof from;
  ssize_t n = recvfrom(fd, answer, sizeof answer, 0, (struct sockaddr *)&from, &from_len);
  CHECK(n > 12 && answer[0] == query[0] && answer[1] == query[1]);
  CHECK(from_len == sizeof from && from.sin6_family == AF_INET6);
  CHECK(from.sin6_port == to.sin6_port);
  CHECK(memcmp(&from.sin6_addr, &to.sin6_addr, sizeof to.sin6_addr) == 0);
  puts("mapped: answered from ::ffff:127.0.0.1:53");
  return 0;
}

/* getservbyname and getservbyport read /etc/services; getaddrinfo maps a service name with it. */
static int run_services(void) {
  struct servent *entry = getservbyname("ssh", "tcp");
  CHECK(entry != NULL);
  printf("ssh/tcp: %d\n", ntohs(entry->s_port));
  entry = getservbyname("domain", "udp");
  CHECK(entry != NULL);
  printf("domain/udp: %d\n", ntohs(entry->s_port));
  entry = getservbyport(htons(HTTPS_PORT), "tcp");
  CHECK(entry != NULL);
  printf("%d/tcp: %s\n", HTTPS_PORT, entry->s_name);
  printf("nosuch/tcp: %s\n", getservbyname("nosuch", "tcp") ? "found" : "none");
  lookup("http service", "192.0.2.1", "http", AF_INET, SOCK_STREAM, 0);
  return 0;
}

/* The whole of `path`, NUL-terminated, or NULL with errno set. */
static char *read_file(const char *path) {
  static char text[FILE_BYTES];
  int fd = open(path, O_RDONLY);
  if (fd < 0) return NULL;
  ssize_t total = 0;
  for (;;) {
    ssize_t n = read(fd, text + total, sizeof text - 1 - total);
    CHECK(n >= 0);
    if (n == 0) break;
    total += n;
  }
  CHECK(close(fd) == 0);
  text[total] = 0;
  return text;
}

/* resolv.conf names the forwarder; /etc/machine-id is unchanged; /etc itself stays absent. */
static int run_files(void) {
  const char *resolv = read_file("/etc/resolv.conf");
  CHECK(resolv != NULL);
  CHECK(strncmp(resolv, "nameserver 127.0.0.1\n", strlen("nameserver 127.0.0.1\n")) == 0);
  printf("resolv.conf: %.*s\n", (int)(strchr(resolv, '\n') - resolv), resolv);
  const char *id = read_file("/etc/machine-id");
  CHECK(id != NULL);
  CHECK(strlen(id) == MACHINE_ID_DIGITS + 1 && id[MACHINE_ID_DIGITS] == '\n');
  CHECK(strspn(id, "0123456789abcdef") == MACHINE_ID_DIGITS);
  puts("machine-id: 32 lowercase hex digits");
  struct stat st;
  CHECK(stat("/etc/hosts", &st) == 0);
  printf("hosts: regular %d, mode %o\n", S_ISREG(st.st_mode) ? 1 : 0, st.st_mode & 0777);
  errno = 0;
  CHECK(open("/etc/hosts", O_WRONLY) < 0);
  printf("write hosts: %s\n", errno == EACCES ? "EACCES" : "other");
  errno = 0;
  CHECK(stat("/etc", &st) < 0);
  printf("stat /etc: %s\n", errno == ENOENT ? "ENOENT" : "other");
  return 0;
}

static int address_family(int family) {
  if (family == 4) return AF_INET;
  if (family == 6) return AF_INET6;
  return AF_UNSPEC;
}

/* One row per NAME FAMILY FLAGS triple, FAMILY being 0, 4 or 6 and FLAGS getaddrinfo's ai_flags,
 * for tests/lookup-parity-libc.test.ts to compare with RuntimeNetwork.lookup. */
static int run_gai(int count, char **triples) {
  for (int i = 0; i + 2 < count; i += 3) {
    int af = address_family(atoi(triples[i + 1]));
    lookup(triples[i], triples[i], NULL, af, SOCK_STREAM, atoi(triples[i + 2]));
  }
  return 0;
}

int main(int argc, char **argv) {
  const char *mode = argc >= 2 ? argv[1] : "";
  if (argc == 2 && strcmp(mode, "lookup") == 0)
    return run_lookup();
  if (argc == 2 && strcmp(mode, "big") == 0)
    return run_big();
  if (argc == 2 && strcmp(mode, "trunc") == 0)
    return run_trunc();
  if (argc == 2 && strcmp(mode, "mapped") == 0)
    return run_mapped();
  if (argc == 2 && strcmp(mode, "services") == 0)
    return run_services();
  if (argc == 2 && strcmp(mode, "files") == 0)
    return run_files();
  if (argc == 3 && strcmp(mode, "name") == 0) {
    lookup(argv[2], argv[2], NULL, AF_INET, SOCK_STREAM, 0);
    return 0;
  }
  if (argc == 3 && strcmp(mode, "both") == 0) {
    lookup(argv[2], argv[2], NULL, AF_UNSPEC, SOCK_STREAM, 0);
    return 0;
  }
  if (argc == 3 && strcmp(mode, "announce") == 0) {
    puts("asking");
    fflush(stdout);
    lookup(argv[2], argv[2], NULL, AF_INET, SOCK_STREAM, 0);
    return 0;
  }
  if (argc >= 2 && strcmp(mode, "gai") == 0 && (argc - 2) % 3 == 0)
    return run_gai(argc - 2, argv + 2);
  if (argc == 3 && strcmp(mode, "host") == 0) {
    host_row(argv[2]);
    return 0;
  }
  fprintf(stderr,
          "usage: %s lookup|big|trunc|mapped|services|files|name NAME|both NAME|announce NAME|"
          "host NAME|gai [NAME FAMILY FLAGS]...\n",
          argv[0]);
  return 64;
}
