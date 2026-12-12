// A pollfd whose events are 0 waits only for an error, a hangup or a closed descriptor, and a
// descriptor that is just readable or writable never wakes it. Both builds call libc. Waffle also
// checks the raw FD_STATE event against the same result (docs/host-abi.md#poll-state).
// Both builds must print fixtures/libc-poll-fd-state.expected.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#ifdef __wasi__
#include <wasi/api.h>
#endif

// How long a quiet descriptor is watched to show it does not wake the wait; it bounds nothing.
#define QUIET_MS 50
// A cap that only bounds a hang: a state that should fire does so at once.
#define HANG_MS 5000

static void fail(const char *what) {
  printf("FAIL %s: %s\n", what, strerror(errno));
  exit(1);
}

#ifdef __wasi__
// Waffle's FD_STATE subscription tag and its marked state bits: Linux's POLLERR, POLLHUP and
// POLLNVAL shifted left by 8, under the REVENTS mark.
#define EVENTTYPE_FD_STATE 3
#define FD_USERDATA 1
#define CLOCK_USERDATA 2
#define REVENTS 0x8000
#define MARKED_ERR 0x0800
#define MARKED_HUP 0x1000
#define MARKED_NVAL 0x2000

// The states that ended the wait on fd, or 0 when the wait ran out.
static int raw_state(int fd, int timeout_ms) {
  __wasi_subscription_t subscriptions[2] = {
      {.userdata = FD_USERDATA, .u.tag = EVENTTYPE_FD_STATE, .u.u.fd_read.file_descriptor = fd},
      {.userdata = CLOCK_USERDATA,
       .u.tag = __WASI_EVENTTYPE_CLOCK,
       .u.u.clock.id = __WASI_CLOCKID_MONOTONIC,
       .u.u.clock.timeout = (__wasi_timestamp_t)timeout_ms * 1000000},
  };
  __wasi_event_t events[2];
  __wasi_size_t count = 0;
  __wasi_errno_t error = __wasi_poll_oneoff(subscriptions, events, 2, &count);
  if (error != 0) {
    errno = error;
    fail("poll_oneoff");
  }
  if (count != 1) fail("expected exactly one poll event");
  const __wasi_event_t *event = &events[0];
  if (event->userdata == CLOCK_USERDATA) {
    if (event->type != __WASI_EVENTTYPE_CLOCK || event->error != __WASI_ERRNO_SUCCESS)
      fail("invalid clock event");
    return 0;
  }
  if (event->userdata != FD_USERDATA || event->type != EVENTTYPE_FD_STATE ||
      event->fd_readwrite.nbytes != 0)
    fail("invalid FD_STATE event");
  __wasi_eventrwflags_t flags = event->fd_readwrite.flags;
  if ((flags & REVENTS) == 0) fail("unmarked FD_STATE event");
  int state = 0;
  if (flags & MARKED_ERR) state |= POLLERR;
  if (flags & MARKED_HUP) state |= POLLHUP;
  if (flags & MARKED_NVAL) state |= POLLNVAL;
  if (!state) fail("FD_STATE fired without ERR, HUP or NVAL");
  return state;
}
#endif

static void print_events(short events) {
  if (events & ~(POLLIN | POLLOUT | POLLERR | POLLHUP | POLLNVAL)) fail("unexpected revents");
  char names[32] = "";
  if (events & POLLIN) strcat(names, "|IN");
  if (events & POLLOUT) strcat(names, "|OUT");
  if (events & POLLERR) strcat(names, "|ERR");
  if (events & POLLHUP) strcat(names, "|HUP");
  if (events & POLLNVAL) strcat(names, "|NVAL");
  printf(" %s", events == 0 ? "none" : names + 1);
}

static void state_line(const char *label, int fd, int timeout_ms) {
  struct pollfd entry = {.fd = fd, .events = 0};
  int ready = poll(&entry, 1, timeout_ms);
  if (ready < 0) fail("poll");
  if (ready != (entry.revents != 0)) fail("poll count");
#ifdef __wasi__
  if (raw_state(fd, timeout_ms) != entry.revents) fail("FD_STATE disagrees with poll");
#endif
  printf("%s", label);
  print_events(entry.revents);
  putchar('\n');
}

// A connected loopback pair: *client connected to the returned accepted socket.
static int connected_pair(int *client) {
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = 0};
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int server = socket(AF_INET, SOCK_STREAM, 0);
  if (server < 0) fail("socket");
  if (bind(server, (struct sockaddr *)&address, sizeof address) != 0) fail("bind");
  if (listen(server, 4) != 0) fail("listen");
  socklen_t length = sizeof address;
  if (getsockname(server, (struct sockaddr *)&address, &length) != 0) fail("getsockname");
  *client = socket(AF_INET, SOCK_STREAM, 0);
  if (*client < 0) fail("socket");
  if (connect(*client, (struct sockaddr *)&address, sizeof address) != 0) fail("connect");
  int accepted = accept(server, NULL, NULL);
  if (accepted < 0) fail("accept");
  close(server);
  return accepted;
}

// Waits until fd is readable, so a peer's bytes or FIN have arrived.
static void wait_readable(int fd) {
  struct pollfd entry = {.fd = fd, .events = POLLIN};
  if (poll(&entry, 1, HANG_MS) != 1 || !(entry.revents & POLLIN)) fail("never readable");
}

static void socket_rows(void) {
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  if (write(pair[1], "x", 1) != 1) fail("unix write");
  state_line("unix-muted-unread", pair[0], QUIET_MS);
  close(pair[1]);
  state_line("unix-peer-closed", pair[0], HANG_MS);
  close(pair[0]);

  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) fail("socketpair");
  if (write(pair[0], "x", 1) != 1) fail("unix write");
  close(pair[1]);
  state_line("unix-reset", pair[0], HANG_MS);
  close(pair[0]);

  int client;
  int peer = connected_pair(&client);
  if (send(peer, "x", 1, 0) != 1) fail("send");
  wait_readable(client);
  state_line("tcp-muted-unread", client, QUIET_MS);
  char byte;
  if (recv(client, &byte, 1, 0) != 1 || byte != 'x') fail("drain TCP byte");
  if (shutdown(peer, SHUT_WR) != 0) fail("SHUT_WR");
  wait_readable(client);
  if (recv(client, &byte, 1, 0) != 0) fail("expected EOF after FIN");
  state_line("tcp-peer-fin", client, QUIET_MS);
  close(client);
  close(peer);

  peer = connected_pair(&client);
  struct linger linger = {.l_onoff = 1, .l_linger = 0};
  if (setsockopt(peer, SOL_SOCKET, SO_LINGER, &linger, sizeof linger) != 0) fail("SO_LINGER");
  close(peer);
  state_line("tcp-reset", client, HANG_MS);
  close(client);
}

static volatile sig_atomic_t caught_alarm;

static void on_alarm(int signal) { caught_alarm = 1; }

// A periodic signal also interrupts a wait if its first tick arrives before
// the call. Assert the outcome, independent of how long the wait took.
static void interrupted_select(int hung_up, int quiet) {
  struct sigaction action = {.sa_handler = on_alarm};
  sigemptyset(&action.sa_mask);
  if (sigaction(SIGALRM, &action, NULL) != 0) fail("sigaction");
  struct itimerval timer = {.it_interval = {.tv_usec = 50000}};
  timer.it_value = timer.it_interval;
  if (setitimer(ITIMER_REAL, &timer, NULL) != 0) fail("setitimer");

  fd_set except, reads;
  FD_ZERO(&except);
  FD_SET(hung_up, &except);
  int result = pselect(hung_up + 1, NULL, NULL, &except, NULL, NULL);
  if (result != -1 || errno != EINTR || !caught_alarm) fail("except-only pselect");
  puts("pselect-except-hup EINTR");

  FD_ZERO(&except);
  FD_SET(hung_up, &except);
  FD_ZERO(&reads);
  FD_SET(quiet, &reads);
  int highest = quiet > hung_up ? quiet : hung_up;
  struct timeval limit = {.tv_sec = HANG_MS / 1000};
  caught_alarm = 0;
  result = select(highest + 1, &reads, NULL, &except, &limit);
  if (result != -1 || errno != EINTR || !caught_alarm) fail("mixed select");
  puts("select-quiet-read-except-hup EINTR");

  struct itimerval disarmed = {0};
  if (setitimer(ITIMER_REAL, &disarmed, NULL) != 0) fail("disarm");
  // Keep the handler installed in case a final tick was queued before disarm.
}

static void select_rows(int hung_up, int readable, int closed) {
  fd_set except, reads;
  FD_ZERO(&except);
  FD_SET(closed, &except);
  struct timeval zero = {0};
  if (select(closed + 1, NULL, NULL, &except, &zero) != -1 || errno != EBADF)
    fail("invalid exception fd");
  puts("select-except-closed EBADF");

  FD_ZERO(&except);
  FD_SET(hung_up, &except);
  FD_SET(readable, &except);
  FD_ZERO(&reads);
  FD_SET(readable, &reads);
  int highest = readable > hung_up ? readable : hung_up;
  struct timespec now = {0};
  int ready = pselect(highest + 1, &reads, NULL, &except, &now, NULL);
  if (ready < 0) fail("mixed pselect");
  printf("pselect-mixed %d read=%d except=%d\n", ready, !!FD_ISSET(readable, &reads),
         FD_ISSET(hung_up, &except) || FD_ISSET(readable, &except));
}

// The same readable pipe is muted in one entry and watched in another.
// A closed descriptor and a hangup count separately, even with a zero timeout.
static void mixed_rows(int hung_up) {
  int ends[2];
  if (pipe(ends) != 0) fail("pipe");
  interrupted_select(hung_up, ends[0]);
  if (write(ends[1], "x", 1) != 1) fail("pipe write");
  int closed = dup(ends[0]);
  if (closed < 0 || close(closed) != 0) fail("closed fd");
  select_rows(hung_up, ends[0], closed);
  struct pollfd entries[] = {
      {.fd = ends[0], .events = 0},
      {.fd = ends[0], .events = POLLIN},
      {.fd = ends[1], .events = POLLOUT},
      {.fd = hung_up, .events = 0},
      {.fd = closed, .events = POLLPRI},
      {.fd = -1, .revents = POLLERR},
  };
  struct timespec zero = {0};
  size_t count = sizeof entries / sizeof entries[0];
  int ready = ppoll(entries, count, &zero, NULL);
  if (ready < 0) fail("mixed ppoll");
  printf("ppoll-mixed %d", ready);
  for (size_t i = 0; i < count; i++) print_events(entries[i].revents);
  putchar('\n');

  struct pollfd pri = {.fd = hung_up, .events = POLLPRI};
  ready = poll(&pri, 1, 0);
  if (ready < 0) fail("POLLPRI");
  printf("poll-pri %d", ready);
  print_events(pri.revents);
  putchar('\n');
  close(ends[0]);
  close(ends[1]);
}

static void descriptor_rows(void) {
  int master, slave;
  if (openpty(&master, &slave, NULL, NULL, NULL) != 0) fail("openpty");
  state_line("pty-slave-open", slave, QUIET_MS);
  if (close(master) != 0) fail("close master");
  state_line("pty-master-gone", slave, HANG_MS);
  close(slave);

  int ends[2];
  if (pipe(ends) != 0) fail("pipe");
  state_line("pipe-open", ends[1], QUIET_MS);
  close(ends[0]);
  state_line("pipe-reader-gone", ends[1], HANG_MS);
  close(ends[1]);

  if (pipe(ends) != 0) fail("pipe");
  close(ends[1]);
  state_line("pipe-writer-gone", ends[0], HANG_MS);
  mixed_rows(ends[0]);
  close(ends[0]);

  int file = open("libc-poll-fd-state.tmp", O_RDWR | O_CREAT | O_TRUNC, 0600);
  if (file < 0) fail("open");
  state_line("regular-file", file, QUIET_MS);
  close(file);
  if (unlink("libc-poll-fd-state.tmp") != 0) fail("unlink");
  state_line("closed-descriptor", file, HANG_MS);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  socket_rows();
  descriptor_rows();
  return 0;
}
