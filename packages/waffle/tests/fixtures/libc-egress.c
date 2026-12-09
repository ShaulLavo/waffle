// Outbound TCP authority across spawn, exec, fork and descriptor inheritance. Each egress
// record the test page injects answers a connect with its one-byte tag, then echoes.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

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

static struct sockaddr_in external(void) {
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof sin);
  sin.sin_family = AF_INET;
  sin.sin_port = htons(7000);
  CHECK(inet_pton(AF_INET, "198.51.100.7", &sin.sin_addr) == 1);
  return sin;
}

static void recv_exact(int fd, char *buf, size_t len) {
  size_t got = 0;
  while (got < len) {
    ssize_t n = recv(fd, buf + got, len - got, 0);
    CHECK(n > 0);
    got += (size_t)n;
  }
}

/* Connect to the external peer and return the record tag its connector sent first. */
static int connect_tagged(char *tag) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(fd >= 0);
  struct sockaddr_in to = external();
  CHECK(connect(fd, (struct sockaddr *)&to, sizeof to) == 0);
  recv_exact(fd, tag, 1);
  return fd;
}

static void echo(int fd) {
  char buf[4];
  CHECK(send(fd, "ping", 4, 0) == 4);
  recv_exact(fd, buf, sizeof buf);
  CHECK(memcmp(buf, "ping", 4) == 0);
}

static void report(const char *label, char tag) {
  printf("%s: %c\n", label, tag);
  fflush(stdout);
}

static int run_connect(const char *label) {
  char tag = 0;
  int fd = connect_tagged(&tag);
  echo(fd);
  CHECK(close(fd) == 0);
  report(label, tag);
  return 0;
}

static pid_t spawn(char **argv) {
  pid_t child = -1;
  CHECK(posix_spawn(&child, argv[0], NULL, NULL, argv, environ) == 0);
  return child;
}

/* Phase 1 child connects with its parent's record, then execs a program that connects again. */
static int run_fork(const char *target) {
  pid_t child = fork();
  CHECK(child >= 0);
  if (child == 0) {
    run_connect("fork-child");
    char *next[] = {(char *)target, (char *)"connect", NULL};
    execv(target, next);
    _exit(3);
  }
  int status = 0;
  CHECK(waitpid(child, &status, 0) == child);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  puts("fork: ok");
  return 0;
}

/*
 * Hand a connected and an unconnected socket to `target`, then exit without waiting. The child
 * sees EOF on the pipe only once this process has exited and closed the write end.
 */
static int run_hold(const char *target) {
  char tag = 0;
  int connected = connect_tagged(&tag);
  int unconnected = socket(AF_INET, SOCK_STREAM, 0);
  CHECK(unconnected >= 0);
  int gate[2];
  CHECK(pipe(gate) == 0);
  CHECK(fcntl(gate[1], F_SETFD, FD_CLOEXEC) == 0);
  char connected_arg[16], unconnected_arg[16], gate_arg[16];
  snprintf(connected_arg, sizeof connected_arg, "%d", connected);
  snprintf(unconnected_arg, sizeof unconnected_arg, "%d", unconnected);
  snprintf(gate_arg, sizeof gate_arg, "%d", gate[0]);
  char *argv[] = {(char *)target, (char *)"use", connected_arg, unconnected_arg, gate_arg, NULL};
  spawn(argv);
  report("hold", tag);
  return 0;
}

/* Spawn `argv` and wait for it, then report that it was reaped. */
static int run_reap(char **argv) {
  pid_t child = spawn(argv);
  int status = 0;
  CHECK(waitpid(child, &status, 0) == child);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  puts("reaped");
  fflush(stdout);
  return 0;
}

/*
 * Fork a child that execs `child connect`, without waiting for it. Then exit, or replace this
 * image with `target connect` when a target is given.
 */
static int run_fork_exec(const char *child, const char *target) {
  pid_t pid = fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    char *next[] = {(char *)child, (char *)"connect", NULL};
    execv(child, next);
    _exit(3);
  }
  if (target == NULL)
    return 0;
  char *next[] = {(char *)target, (char *)"connect", NULL};
  execv(target, next);
  fail("execv", __LINE__);
  return 2;
}

static int run_use(int connected, int unconnected, int gate) {
  char byte = 0;
  CHECK(read(gate, &byte, 1) == 0);
  struct sockaddr_in to = external();
  errno = 0;
  CHECK(connect(unconnected, (struct sockaddr *)&to, sizeof to) == -1 &&
        errno == ENETUNREACH);
  echo(connected);
  CHECK(close(connected) == 0);
  puts("use: ok");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "connect") == 0)
    return run_connect("connect");
  if (argc >= 3 && strcmp(argv[1], "exec") == 0) {
    execv(argv[2], argv + 2);
    fail("execv", __LINE__);
  }
  if (argc == 3 && strcmp(argv[1], "fork") == 0)
    return run_fork(argv[2]);
  if (argc == 3 && strcmp(argv[1], "hold") == 0)
    return run_hold(argv[2]);
  if (argc >= 3 && strcmp(argv[1], "reap") == 0)
    return run_reap(argv + 2);
  if ((argc == 3 || argc == 4) && strcmp(argv[1], "fork-exec") == 0)
    return run_fork_exec(argv[2], argc == 4 ? argv[3] : NULL);
  if (argc == 5 && strcmp(argv[1], "use") == 0)
    return run_use(atoi(argv[2]), atoi(argv[3]), atoi(argv[4]));
  fprintf(stderr,
          "usage: %s connect|exec|reap PATH ARGS...|fork|hold PATH|fork-exec CHILD [PATH]\n",
          argv[0]);
  return 64;
}
