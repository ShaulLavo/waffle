// Native Linux oracle. O_PATH holds the symlink itself across exit and reap.
#define _GNU_SOURCE
#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int hold(pid_t pid, int fd, const char *name) {
  char path[128], target[4096];
  if (fd < 0) snprintf(path, sizeof path, "/proc/%d/exe", pid);
  else snprintf(path, sizeof path, "/proc/%d/fd/%d", pid, fd);
  int link = open(path, O_PATH | O_NOFOLLOW);
  struct stat st;
  assert(link >= 0 && fstat(link, &st) == 0 && S_ISLNK(st.st_mode));
  assert(readlinkat(link, "", target, sizeof target) > 0);
  printf("%s %o %ld\n", name, st.st_mode & 0777, (long)st.st_size);
  return link;
}

static const char *link_error(int link) {
  char buf[4096];
  assert(readlinkat(link, "", buf, sizeof buf) == -1);
  if (errno == EACCES) return "EACCES";
  assert(errno == ENOENT);
  return "ENOENT";
}

int main(void) {
  const int modes[] = {O_RDONLY, O_WRONLY, O_RDWR};
  const char *names[] = {"read", "write", "readwrite"};
  int files[3], barrier[2];
  for (int i = 0; i < 3; ++i) {
    files[i] = open("/dev/null", modes[i]);
    assert(files[i] >= 0);
  }
  assert(pipe(barrier) == 0);
  pid_t pid = fork();
  assert(pid >= 0);
  if (!pid) {
    char c;
    close(barrier[1]);
    _exit(read(barrier[0], &c, 1) != 0);
  }
  close(barrier[0]);
  int exe = hold(pid, -1, "exe"), links[3];
  for (int i = 0; i < 3; ++i) {
    links[i] = hold(pid, files[i], names[i]);
    close(files[i]);
  }
  char path[128];
  snprintf(path, sizeof path, "/proc/%d/fd", pid);
  int dir = open(path, O_DIRECTORY | O_RDONLY);
  assert(dir >= 0);
  close(barrier[1]);
  siginfo_t info;
  assert(waitid(P_PID, pid, &info, WEXITED | WNOWAIT) == 0 && !info.si_status);
  printf("zombie %s %s", link_error(exe), link_error(links[0]));
  char buf[4096];
  ssize_t n = getdents64(dir, buf, sizeof buf);
  assert(n > 0);
  for (ssize_t pos = 0; pos < n;) {
    struct dirent64 *entry = (struct dirent64 *)(buf + pos);
    printf(" %s", entry->d_name);
    pos += entry->d_reclen;
  }
  puts("");
  assert(waitpid(pid, NULL, 0) == pid);
  assert(lseek(dir, 0, SEEK_SET) == 0);
  assert(getdents64(dir, buf, sizeof buf) == -1 && errno == ENOENT);
  printf("reaped %s %s ENOENT\n", link_error(exe), link_error(links[0]));
  close(dir);
  close(exe);
  for (int i = 0; i < 3; ++i) close(links[i]);
}
