// Opens of final links and descriptor names, with and without O_NOFOLLOW. Built natively and run
// with an empty directory argument it prints Linux's answers, staged-open-matrix.expected, which
// posix-spawn-exec.test.ts checks spawn open actions against:
//   cc -O2 -Wall -o matrix staged-open-matrix.c && ./matrix "$(mktemp -d)"
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *const names[] = {"dirlink",   "filelink",  "dangling",
                                    "/dev/fd/3", "/dev/fd/4", "/proc/self/fd/3"};

static const struct {
  const char *label;
  int flags;
} sets[] = {
    {"RDONLY", O_RDONLY},
    {"DIRECTORY", O_RDONLY | O_DIRECTORY},
    {"WRONLY", O_WRONLY},
    {"WR|CREAT", O_WRONLY | O_CREAT},
    {"WR|CREAT|EXCL", O_WRONLY | O_CREAT | O_EXCL},
    {"WR|TRUNC", O_WRONLY | O_TRUNC},
    {"RDONLY|TRUNC", O_RDONLY | O_TRUNC},
    {"CREAT|DIRECTORY", O_RDONLY | O_CREAT | O_DIRECTORY},
};

static const char *error_name(int error) {
  static char unnamed[16];
  switch (error) {
  case 0:
    return "ok";
  case ENOENT:
    return "ENOENT";
  case EEXIST:
    return "EEXIST";
  case EINVAL:
    return "EINVAL";
  case ENOTDIR:
    return "ENOTDIR";
  case EISDIR:
    return "EISDIR";
  case ELOOP:
    return "ELOOP";
  case EACCES:
    return "EACCES";
  default:
    // One word, so the line keeps its four columns.
    snprintf(unnamed, sizeof unnamed, "E%d", error);
    return unnamed;
  }
}

// fd 3 is the directory itself and fd 4 its five-byte `file`.
static int setup(const char *dir) {
  if (chdir(dir) != 0 || mkdir("dir", 0755) != 0) return 1;
  int file = open("file", O_RDWR | O_CREAT | O_EXCL, 0644);
  if (file < 0 || write(file, "hello", 5) != 5) return 1;
  if (symlink("dir", "dirlink") || symlink("file", "filelink") || symlink("missing", "dangling"))
    return 1;
  int here = open(".", O_RDONLY | O_DIRECTORY);
  int high_file = fcntl(file, F_DUPFD, 20), high_dir = fcntl(here, F_DUPFD, 20);
  close(file);
  close(here);
  if (dup2(high_dir, 3) != 3 || dup2(high_file, 4) != 4) return 1;
  close(high_dir);
  close(high_file);
  return 0;
}

static void print_name(int follow, const char *name) {
  char path[64];
  for (int slash = 0; slash < 2; slash++) {
    snprintf(path, sizeof path, "%s%s", name, slash ? "/" : "");
    for (unsigned set = 0; set < sizeof sets / sizeof sets[0]; set++) {
      int fd = open(path, sets[set].flags | (follow ? 0 : O_NOFOLLOW), 0644);
      int error = fd >= 0 ? 0 : errno;
      if (fd >= 0) close(fd);
      // Every row starts from the same tree: an O_CREAT through `dangling` made `missing`, and
      // O_TRUNC may have emptied the file.
      unlink("missing");
      if (ftruncate(4, 5) != 0) return;
      printf("%s %s %s %s\n", follow ? "follow" : "nofollow", path, sets[set].label,
             error_name(error));
    }
  }
}

int main(int argc, char **argv) {
  if (argc != 2 || setup(argv[1]) != 0) return 1;
  for (int follow = 0; follow < 2; follow++) {
    for (unsigned name = 0; name < sizeof names / sizeof names[0]; name++)
      print_name(follow, names[name]);
  }
  return 0;
}
