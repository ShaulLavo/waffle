// POSIX TTY, PTY, termios, ioctl and devfs path conformance through Waffle's patched wasi-libc.
// Built by tooling/test-wasi-libc.ts with -D_GNU_SOURCE, waffle-command-cwd.o and waffle-process.o,
// and run by tests/tty-libc.test.ts through the real runtime, broker and Workers.
#include <errno.h>
#include <fcntl.h>
#include <pty.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

_Static_assert(sizeof(struct termios) == 60, "struct termios must be 60 bytes");
_Static_assert(offsetof(struct termios, c_iflag) == 0, "c_iflag offset");
_Static_assert(offsetof(struct termios, c_oflag) == 4, "c_oflag offset");
_Static_assert(offsetof(struct termios, c_cflag) == 8, "c_cflag offset");
_Static_assert(offsetof(struct termios, c_lflag) == 12, "c_lflag offset");
_Static_assert(offsetof(struct termios, c_line) == 16, "c_line offset");
_Static_assert(offsetof(struct termios, c_cc) == 17, "c_cc offset");
_Static_assert(offsetof(struct termios, __c_ispeed) == 52, "__c_ispeed offset");
_Static_assert(offsetof(struct termios, __c_ospeed) == 56, "__c_ospeed offset");
_Static_assert(sizeof(struct winsize) == 8, "struct winsize must be 8 bytes");
_Static_assert(offsetof(struct winsize, ws_row) == 0, "ws_row offset");
_Static_assert(offsetof(struct winsize, ws_col) == 2, "ws_col offset");
_Static_assert(offsetof(struct winsize, ws_xpixel) == 4, "ws_xpixel offset");
_Static_assert(offsetof(struct winsize, ws_ypixel) == 6, "ws_ypixel offset");

#define IMPORT(name) __attribute__((import_module("runtime_proc"), import_name(name)))
IMPORT("spawn") extern int32_t process_spawn(const char *request, uint32_t length);

static int failures;
static volatile sig_atomic_t hup_count;

static void on_sighup(int sig) {
  (void)sig;
  hup_count++;
}

#define CHECK(condition)                                                                   \
  do {                                                                                     \
    if (!(condition)) {                                                                    \
      fprintf(stderr, "FAIL line %d: %s (errno %d)\n", __LINE__, #condition, errno);       \
      failures++;                                                                          \
    }                                                                                      \
    errno = 0;                                                                             \
  } while (0)

static int run_login_child(void) {
  if (login_tty(3) != 0)
    return 10;
  if (!isatty(0) || !isatty(1) || !isatty(2))
    return 11;
  pid_t me = getpid();
  if (tcgetsid(0) != me || tcgetpgrp(0) != me)
    return 12;
  const char msg[] = "login-ok\n";
  if (write(1, msg, sizeof(msg) - 1) != (ssize_t)(sizeof(msg) - 1))
    return 13;
  return 0;
}

static int32_t spawn_login_child(const char *self, int slave_fd) {
  char request[512];
  int length = snprintf(
      request, sizeof request,
      "{\"executable\":\"%s\",\"argv\":[\"%s\",\"login-child\"],\"env\":{},"
      "\"cwd\":\"/\",\"job\":-1,\"fds\":[{\"child\":3,\"parent\":%d}]}",
      self, self, slave_fd);
  if (length < 0 || (size_t)length >= sizeof request)
    return -1;
  return process_spawn(request, (uint32_t)length);
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "login-child") == 0)
    return run_login_child();

  // 1. openpty + layout round-trips (termios & winsize) + canonical/raw I/O + echo.
  int m1 = -1, s1 = -1;
  char name1[64] = {0};
  struct winsize ws_init = {24, 80, 640, 480};
  CHECK(openpty(&m1, &s1, name1, NULL, &ws_init) == 0);
  CHECK(m1 >= 0 && s1 >= 0);
  CHECK(strcmp(name1, "/dev/pts/0") == 0);
  CHECK(isatty(m1) == 1);
  CHECK(isatty(s1) == 1);

  struct winsize ws_got;
  memset(&ws_got, 0, sizeof ws_got);
  CHECK(tcgetwinsize(s1, &ws_got) == 0);
  CHECK(ws_got.ws_row == 24 && ws_got.ws_col == 80 && ws_got.ws_xpixel == 640 &&
        ws_got.ws_ypixel == 480);

  struct termios t_def;
  memset(&t_def, 0, sizeof t_def);
  CHECK(tcgetattr(s1, &t_def) == 0);
  CHECK((t_def.c_lflag & (ICANON | ECHO | ISIG)) == (ICANON | ECHO | ISIG));
  CHECK((t_def.c_oflag & (OPOST | ONLCR)) == (OPOST | ONLCR));
  CHECK((t_def.c_iflag & ICRNL) == ICRNL);
  CHECK(cfgetospeed(&t_def) == B38400);
  CHECK(t_def.c_cc[VINTR] == 0x03);
  CHECK(t_def.c_cc[VEOF] == 0x04);
  CHECK(t_def.c_cc[VSUSP] == 0x1a);

  // Canonical line read + FIONREAD + master echo.
  CHECK(write(m1, "hello\n", 6) == 6);
  int avail = 0;
  CHECK(ioctl(s1, FIONREAD, &avail) == 0 && avail == 6);
  char buf[64] = {0};
  CHECK(read(s1, buf, sizeof buf) == 6);
  CHECK(memcmp(buf, "hello\n", 6) == 0);
  memset(buf, 0, sizeof buf);
  CHECK(read(m1, buf, sizeof buf) == 7);
  CHECK(memcmp(buf, "hello\r\n", 7) == 0);

  // Raw mode + speed + winsize round-trip.
  struct termios t_raw = t_def;
  cfmakeraw(&t_raw);
  CHECK(cfsetospeed(&t_raw, B115200) == 0);
  CHECK(cfsetispeed(&t_raw, B9600) == 0);
  t_raw.c_cc[VMIN] = 1;
  t_raw.c_cc[VTIME] = 0;
  CHECK(tcsetattr(s1, TCSANOW, &t_raw) == 0);

  struct termios t_back;
  memset(&t_back, 0, sizeof t_back);
  CHECK(tcgetattr(s1, &t_back) == 0);
  CHECK((t_back.c_lflag & (ICANON | ECHO | ISIG | IEXTEN)) == 0);
  CHECK((t_back.c_oflag & OPOST) == 0);
  CHECK(cfgetospeed(&t_back) == B115200);
  CHECK(cfgetispeed(&t_back) == B9600);
  CHECK(t_back.c_cc[VMIN] == 1 && t_back.c_cc[VTIME] == 0);

  // Raw single-byte read without newline and without echo.
  CHECK(write(m1, "Z", 1) == 1);
  char ch = 0;
  CHECK(read(s1, &ch, 1) == 1 && ch == 'Z');
  int m1_avail = -1;
  CHECK(ioctl(m1, FIONREAD, &m1_avail) == 0 && m1_avail == 0);

  // Control helpers & winsize update.
  CHECK(tcflush(s1, TCIOFLUSH) == 0);
  CHECK(tcdrain(s1) == 0);
  CHECK(tcsendbreak(s1, 0) == 0);
  CHECK(tcflow(s1, TCOON) == 0);
  struct winsize ws_next = {40, 120, 960, 640};
  CHECK(tcsetwinsize(s1, &ws_next) == 0);
  memset(&ws_got, 0, sizeof ws_got);
  CHECK(ioctl(m1, TIOCGWINSZ, &ws_got) == 0);
  CHECK(ws_got.ws_row == 40 && ws_got.ws_col == 120 && ws_got.ws_xpixel == 960 &&
        ws_got.ws_ypixel == 640);

  // Restore canonical mode on s1 for login_tty test later.
  CHECK(tcsetattr(s1, TCSANOW, &t_def) == 0);

  // 2. Second simultaneous PTY + ttyname / ttyname_r / ptsname / ptsname_r / ctermid.
  int m2 = -1, s2 = -1;
  char name2[64] = {0};
  CHECK(openpty(&m2, &s2, name2, NULL, NULL) == 0);
  CHECK(strcmp(name2, "/dev/pts/1") == 0);
  const char *tn1 = ttyname(s1);
  CHECK(tn1 != NULL && strcmp(tn1, "/dev/pts/0") == 0);
  const char *tn2 = ttyname(s2);
  CHECK(tn2 != NULL && strcmp(tn2, "/dev/pts/1") == 0);
  char small_buf[4];
  CHECK(ttyname_r(s2, small_buf, sizeof small_buf) == ERANGE);
  char ok_buf[32];
  CHECK(ttyname_r(s2, ok_buf, sizeof ok_buf) == 0 && strcmp(ok_buf, "/dev/pts/1") == 0);
  CHECK(ttyname_r(999, ok_buf, sizeof ok_buf) == EBADF);

  const char *pn1 = ptsname(m1);
  CHECK(pn1 != NULL && strcmp(pn1, "/dev/pts/0") == 0);
  const char *pn2 = ptsname(m2);
  CHECK(pn2 != NULL && strcmp(pn2, "/dev/pts/1") == 0);
  CHECK(ptsname(s1) == NULL && errno == ENOTTY);
  CHECK(ptsname_r(m1, small_buf, sizeof small_buf) == ERANGE);

  char ct_buf[L_ctermid];
  CHECK(strcmp(ctermid(ct_buf), "/dev/tty") == 0);
  CHECK(strcmp(ctermid(NULL), "/dev/tty") == 0);

  // Non-TTY FIONREAD fallback still works on pipes.
  int pfd[2] = {-1, -1};
  CHECK(pipe(pfd) == 0);
  CHECK(write(pfd[1], "12345", 5) == 5);
  int pipe_avail = 0;
  CHECK(ioctl(pfd[0], FIONREAD, &pipe_avail) == 0 && pipe_avail == 5);
  CHECK(ttyname_r(pfd[0], ok_buf, sizeof ok_buf) == ENOTTY);
  CHECK(grantpt(pfd[0]) == -1 && errno == EINVAL);
  CHECK(unlockpt(pfd[0]) == -1 && errno == EINVAL);
  CHECK(grantpt(999) == -1 && errno == EBADF);
  CHECK(unlockpt(999) == -1 && errno == EBADF);
  close(pfd[0]);
  close(pfd[1]);

  // 3. posix_openpt, locked peer, grantpt, unlockpt, TIOCGPTPEER, O_CLOEXEC, O_NONBLOCK.
  int m3 = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
  CHECK(m3 >= 0);
  CHECK((fcntl(m3, F_GETFD) & FD_CLOEXEC) != 0);
  char p3[32] = {0};
  CHECK(ptsname_r(m3, p3, sizeof p3) == 0 && strcmp(p3, "/dev/pts/2") == 0);

  // Locked peer fails EACCES through both devfs open and TIOCGPTPEER.
  CHECK(open(p3, O_RDWR | O_NOCTTY) == -1 && errno == EACCES);
  CHECK(ioctl(m3, TIOCGPTPEER, O_RDWR | O_NOCTTY) == -1 && errno == EACCES);

  CHECK(grantpt(m3) == 0);
  CHECK(unlockpt(m3) == 0);

  int s3_peer = ioctl(m3, TIOCGPTPEER, O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
  CHECK(s3_peer >= 0);
  CHECK(grantpt(s3_peer) == -1 && errno == EINVAL);
  CHECK(unlockpt(s3_peer) == -1 && errno == EINVAL);
  CHECK((fcntl(s3_peer, F_GETFD) & FD_CLOEXEC) != 0);
  CHECK((fcntl(s3_peer, F_GETFL) & O_NONBLOCK) != 0);
  CHECK(read(s3_peer, &ch, 1) == -1 && errno == EAGAIN);

  // TIOCGPTPEER access-mode enforcement: O_RDONLY blocks write, O_WRONLY blocks read,
  // and missing/unsupported access bits fail EINVAL.
  CHECK(ioctl(m3, TIOCGPTPEER, 0) == -1 && errno == EINVAL);
  CHECK(ioctl(m3, TIOCGPTPEER, O_EXEC) == -1 && errno == EINVAL);
  int s3_ro = ioctl(m3, TIOCGPTPEER, O_RDONLY | O_NOCTTY | O_NONBLOCK);
  CHECK(s3_ro >= 0);
  CHECK(write(s3_ro, "x", 1) == -1 && errno == EBADF);
  CHECK(read(s3_ro, &ch, 1) == -1 && errno == EAGAIN);
  int s3_wo = ioctl(m3, TIOCGPTPEER, O_WRONLY | O_NOCTTY | O_NONBLOCK);
  CHECK(s3_wo >= 0);
  CHECK(read(s3_wo, &ch, 1) == -1 && errno == EBADF);
  CHECK(write(s3_wo, "w", 1) == 1);
  char echo_w[4] = {0};
  CHECK(read(m3, echo_w, sizeof echo_w) == 1 && echo_w[0] == 'w');
  close(s3_ro);
  close(s3_wo);

  // 4. Session leader: /dev/tty without ctty -> ENXIO; O_NOCTTY rooted & dirfd-relative;
  //    ctty acquisition -> /dev/tty + symlink to /dev/tty.
  pid_t sid = setsid();
  CHECK(sid > 0);
  CHECK(open("/dev/tty", O_RDWR) == -1 && errno == ENXIO);

  int s3_root_noctty = open(p3, O_RDWR | O_NOCTTY);
  CHECK(s3_root_noctty >= 0);
  CHECK(open("/dev/tty", O_RDWR) == -1 && errno == ENXIO);

  int pts_dir = open("/dev/pts", O_RDONLY | O_DIRECTORY);
  CHECK(pts_dir >= 0);
  int s3_rel_noctty = openat(pts_dir, "2", O_RDWR | O_NOCTTY);
  CHECK(s3_rel_noctty >= 0);
  CHECK(open("/dev/tty", O_RDWR) == -1 && errno == ENXIO);

  // Open dirfd-relative WITHOUT O_NOCTTY -> acquires controlling terminal.
  int s3_ctty = openat(pts_dir, "2", O_RDWR);
  CHECK(s3_ctty >= 0);
  int tty_fd = open("/dev/tty", O_RDWR);
  CHECK(tty_fd >= 0);
  CHECK(isatty(tty_fd) == 1);
  struct stat tty_path_st, tty_fd_st;
  CHECK(stat("/dev/tty", &tty_path_st) == 0 && fstat(tty_fd, &tty_fd_st) == 0);
  CHECK(S_ISCHR(tty_path_st.st_mode) && S_ISCHR(tty_fd_st.st_mode));
  CHECK(tty_path_st.st_ino == tty_fd_st.st_ino);
  CHECK(tty_fd_st.st_mtim.tv_sec > 0);
  CHECK(tty_path_st.st_atim.tv_sec == tty_fd_st.st_atim.tv_sec &&
        tty_path_st.st_atim.tv_nsec == tty_fd_st.st_atim.tv_nsec);
  CHECK(tty_path_st.st_mtim.tv_sec == tty_fd_st.st_mtim.tv_sec &&
        tty_path_st.st_mtim.tv_nsec == tty_fd_st.st_mtim.tv_nsec);
  CHECK(tty_path_st.st_ctim.tv_sec == tty_fd_st.st_ctim.tv_sec &&
        tty_path_st.st_ctim.tv_nsec == tty_fd_st.st_ctim.tv_nsec);
  struct stat ptmx_path_st, ptmx_fd_st, pts_path_st, pts_fd_st;
  CHECK(stat("/dev/ptmx", &ptmx_path_st) == 0 && fstat(m3, &ptmx_fd_st) == 0);
  CHECK(ptmx_path_st.st_ino == ptmx_fd_st.st_ino &&
        ptmx_path_st.st_mtim.tv_sec == ptmx_fd_st.st_mtim.tv_sec &&
        ptmx_path_st.st_mtim.tv_nsec == ptmx_fd_st.st_mtim.tv_nsec);
  CHECK(stat(p3, &pts_path_st) == 0 && fstat(s3_peer, &pts_fd_st) == 0);
  CHECK(pts_path_st.st_ino == pts_fd_st.st_ino &&
        pts_path_st.st_mtim.tv_sec == pts_fd_st.st_mtim.tv_sec &&
        pts_path_st.st_mtim.tv_nsec == pts_fd_st.st_mtim.tv_nsec);
  CHECK(ttyname_r(tty_fd, ok_buf, sizeof ok_buf) == 0 && strcmp(ok_buf, "/dev/tty") == 0);
  CHECK(tcgetsid(tty_fd) == sid);
  CHECK(tcgetpgrp(tty_fd) == sid);

  // Symlink to /dev/tty: O_NOFOLLOW -> ELOOP, followed open succeeds and talks to m3.
  CHECK(mkdir("/tmp", 0755) == 0 || errno == EEXIST);
  CHECK(symlink("/dev/tty", "/tmp/tty-link") == 0);
  CHECK(open("/tmp/tty-link", O_RDWR | O_NOFOLLOW) == -1 && errno == ELOOP);
  int link_fd = open("/tmp/tty-link", O_RDWR);
  CHECK(link_fd >= 0 && isatty(link_fd) == 1);
  CHECK(write(link_fd, "link-ok", 7) == 7);
  memset(buf, 0, sizeof buf);
  CHECK(read(m3, buf, sizeof buf) == 7 && memcmp(buf, "link-ok", 7) == 0);

  // 5. tcsetpgrp permission & validation errors.
  CHECK(tcsetpgrp(tty_fd, 0) == -1 && errno == EINVAL);
  CHECK(tcsetpgrp(tty_fd, -5) == -1 && errno == EINVAL);
  CHECK(tcsetpgrp(tty_fd, 999999) == -1 && errno == EPERM);
  CHECK(tcsetpgrp(s1, sid) == -1 && errno == ENOTTY);
  CHECK(tcsetpgrp(tty_fd, sid) == 0);

  // 6. login_tty in a child process on s1/m1.
  int32_t child = spawn_login_child(argv[0], s1);
  CHECK(child > 0);
  int wstatus = 0;
  CHECK(waitpid(child, &wstatus, 0) == child);
  CHECK(WIFEXITED(wstatus) && WEXITSTATUS(wstatus) == 0);
  memset(buf, 0, sizeof buf);
  ssize_t n = read(m1, buf, sizeof buf);
  CHECK(n == 10 && memcmp(buf, "login-ok\r\n", 10) == 0);

  // 7. TIOCNOTTY detaches the controlling terminal and delivers SIGHUP to foreground group.
  struct sigaction hup_act, old_hup;
  memset(&hup_act, 0, sizeof hup_act);
  hup_act.sa_handler = on_sighup;
  sigemptyset(&hup_act.sa_mask);
  CHECK(sigaction(SIGHUP, &hup_act, &old_hup) == 0);
  CHECK(ioctl(tty_fd, TIOCNOTTY) == 0);
  CHECK(open("/dev/tty", O_RDWR) == -1 && errno == ENXIO);
  CHECK(sigprocmask(SIG_BLOCK, NULL, NULL) == 0);
  CHECK(hup_count >= 1);
  CHECK(sigaction(SIGHUP, &old_hup, NULL) == 0);

  close(link_fd);
  close(tty_fd);
  close(s3_ctty);
  close(s3_rel_noctty);
  close(s3_root_noctty);
  close(pts_dir);
  close(s3_peer);
  close(m3);
  close(s2);
  close(m2);
  close(s1);
  close(m1);

  if (failures)
    printf("tty-libc: %d failures\n", failures);
  else
    printf("tty-libc: ok\n");
  return failures != 0;
}
