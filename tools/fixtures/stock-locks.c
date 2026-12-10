// Advisory locks among one process's descriptors: flock contention between two opens, POSIX
// record locks released by closing any descriptor of the file, and OFD locks that follow a
// moved descriptor. Built natively it prints Linux's answers; with a second argument it also
// tries the waits only another process could end.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

enum { OFD_GET, OFD_SET, OFD_SETW };

#ifdef __wasi__
#include <wasi/api.h>

// dup2 then close, as one move: the stock host's libc has no dup2.
static int move_fd(int from, int to) { return __wasi_fd_renumber(from, to); }

// wasi-libc's fcntl sends only process-scoped record locks; OFD locks go to the import directly.
// Its OFD commands are F_OFD_GETLK, F_OFD_SETLK and F_OFD_SETLKW, in OFD_GET's order.
enum { WAFFLE_F_OFD_GETLK = 3 };
__attribute__((import_module("runtime_fs"), import_name("fd_lock"))) int
runtime_fd_lock(int fd, int cmd, int type, int whence, long long start, long long len, void *out);
static int ofd(int fd, int op, struct flock *fl) {
  struct { unsigned type; int pid; long long start, len; } out;
  int err = runtime_fd_lock(fd, WAFFLE_F_OFD_GETLK + op, fl->l_type, fl->l_whence, fl->l_start, fl->l_len, &out);
  if (err != 0) return err;
  if (op != OFD_GET) return 0;
  fl->l_type = out.type;
  fl->l_start = out.start;
  fl->l_len = out.len;
  return 0;
}
#else
static int move_fd(int from, int to) {
  if (dup2(from, to) < 0) return errno;
  return close(from) == 0 ? 0 : errno;
}

static const int ofd_cmds[] = { F_OFD_GETLK, F_OFD_SETLK, F_OFD_SETLKW };
static int ofd(int fd, int op, struct flock *fl) {
  return fcntl(fd, ofd_cmds[op], fl) == 0 ? 0 : errno;
}
#endif

static int posix(int fd, int cmd, short type, off_t start, off_t len) {
  struct flock fl = { .l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = len };
  return fcntl(fd, cmd, &fl) == 0 ? 0 : errno;
}

static int ofd_set(int fd, int op, short type, off_t start, off_t len) {
  struct flock fl = { .l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = len };
  return ofd(fd, op, &fl);
}

static int lock(int fd, int operation) { return flock(fd, operation) == 0 ? 0 : errno; }

static void conflict(const char *label, int fd, short type) {
  struct flock fl = { .l_type = type, .l_whence = SEEK_SET };
  int err = ofd(fd, OFD_GET, &fl);
  if (err != 0) printf("%s %s\n", label, strerror(err));
  else if (fl.l_type == F_UNLCK) printf("%s none\n", label);
  else printf("%s %s %lld+%lld\n", label, fl.l_type == F_WRLCK ? "write" : "read",
              (long long)fl.l_start, (long long)fl.l_len);
}

static void show(const char *label, int err) { printf("%s %s\n", label, err == 0 ? "ok" : strerror(err)); }

int main(int argc, char **argv) {
  const char *path = argc > 1 ? argv[1] : "/work/lock";
  int blocking = argc > 2;
  int a = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  int b = open(path, O_RDWR);
  int r = open(path, O_RDONLY);
  if (a < 0 || b < 0 || r < 0) return 1;
  show("flock a ex", lock(a, LOCK_EX));
  show("flock b ex nb", lock(b, LOCK_EX | LOCK_NB));
  if (blocking) show("flock b ex", lock(b, LOCK_EX));
  show("flock a sh", lock(a, LOCK_SH));
  show("flock b sh nb", lock(b, LOCK_SH | LOCK_NB));
  show("flock b un", lock(b, LOCK_UN));
  show("flock a sh|ex", lock(a, LOCK_SH | LOCK_EX));
  close(a);
  show("flock b ex nb after a closes", lock(b, LOCK_EX | LOCK_NB));
  show("setlk b write 10+5", posix(b, F_SETLK, F_WRLCK, 10, 5));
  show("setlk b write 0+0", posix(b, F_SETLK, F_WRLCK, 0, 0));
  conflict("ofd getlk r read", r, F_RDLCK);
  show("ofd setlk r read", ofd_set(r, OFD_SET, F_RDLCK, 0, 0));
  if (blocking) show("ofd setlkw r read", ofd_set(r, OFD_SETW, F_RDLCK, 0, 0));
  show("setlk r write", posix(r, F_SETLK, F_WRLCK, 0, 0));
  show("setlk b write -1+0", posix(b, F_SETLK, F_WRLCK, -1, 0));
  // Linux checks the range before the access mode, and an unlock needs no access.
  show("setlk r write -1+0", posix(r, F_SETLK, F_WRLCK, -1, 0));
  a = open(path, O_RDONLY);
  close(a);
  conflict("ofd getlk r read after another close", r, F_RDLCK);
  show("ofd setlk r read after another close", ofd_set(r, OFD_SET, F_RDLCK, 0, 0));
  show("ofd unlock r", ofd_set(r, OFD_SET, F_UNLCK, 0, 0));
  show("setlk r unlock", posix(r, F_SETLK, F_UNLCK, 0, 0));
  int moved = open(path, O_RDWR);
  show("ofd setlk moved write 100+1", ofd_set(moved, OFD_SET, F_WRLCK, 100, 1));
  show("move moved to b", move_fd(moved, b));
  conflict("ofd getlk r write after the move", r, F_WRLCK);
  close(b);
  conflict("ofd getlk r write after last close", r, F_WRLCK);
  return 0;
}
