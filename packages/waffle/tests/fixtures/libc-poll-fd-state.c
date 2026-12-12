// A pollfd whose events are 0 waits only for an error, a hangup or a closed descriptor, and a
// descriptor that is just readable or writable never wakes it. Natively this is Linux's poll;
// as a Waffle command it is poll_oneoff's FD_STATE subscription (docs/host-abi.md#poll-state).
// Both builds must print fixtures/libc-poll-fd-state.expected.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <pty.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#ifdef __wasi__
#include <wasi/api.h>
#endif

// The states reported whatever a pollfd asked for, by name.
#define STATE_ERR 1
#define STATE_HUP 2
#define STATE_NVAL 4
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
static int wait_state(int fd, int timeout_ms) {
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
  if (flags & MARKED_ERR) state |= STATE_ERR;
  if (flags & MARKED_HUP) state |= STATE_HUP;
  if (flags & MARKED_NVAL) state |= STATE_NVAL;
  if (!state) fail("FD_STATE fired without ERR, HUP or NVAL");
  return state;
}
#else
static int wait_state(int fd, int timeout_ms) {
  struct pollfd entry = {.fd = fd, .events = 0};
  int ready = poll(&entry, 1, timeout_ms);
  if (ready < 0) fail("poll");
  if (ready == 0) return 0;
  int state = 0;
  if (entry.revents & POLLERR) state |= STATE_ERR;
  if (entry.revents & POLLHUP) state |= STATE_HUP;
  if (entry.revents & POLLNVAL) state |= STATE_NVAL;
  return state;
}
#endif

static void state_line(const char *label, int fd, int timeout_ms) {
  int state = wait_state(fd, timeout_ms);
  char names[16] = "";
  if (state & STATE_ERR) strcat(names, "|ERR");
  if (state & STATE_HUP) strcat(names, "|HUP");
  if (state & STATE_NVAL) strcat(names, "|NVAL");
  printf("%s %s\n", label, state == 0 ? "none" : names + 1);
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
