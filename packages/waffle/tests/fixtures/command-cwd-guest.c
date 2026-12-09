// Final-link C proof for Waffle's shared Preview 1 command-cwd CRT startup.
// Intentionally declares no runtime_proc.cwd import, calls no chdir(), and
// never reads PWD to set the working directory. A constructor and main each run
// a relative open and a relative rename; `--rename-cwd FROM TO` then renames
// the working directory and repeats both through it. Its Rust twin is
// command-cwd-rust.rs; both print the same report.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wasi/api.h>

static char ctor_cwd[256];
static int ctor_cwd_ok;
static char ctor_rel[64];
static int ctor_rel_ok;
static int ctor_rel_errno;
static int ctor_rename_errno;

static int rename_errno(const char *from, const char *to) {
  return rename(from, to) == 0 ? 0 : errno;
}

static int read_relative_file(char *out, size_t capacity, int *err_out) {
  int fd = open("rel.txt", O_RDONLY);
  if (fd < 0) {
    *err_out = errno;
    return 0;
  }
  ssize_t count = read(fd, out, capacity - 1);
  int saved = errno;
  close(fd);
  if (count < 0) {
    *err_out = saved;
    return 0;
  }
  out[count] = '\0';
  return 1;
}

__attribute__((constructor)) static void record_startup_cwd(void) {
  if (getcwd(ctor_cwd, sizeof(ctor_cwd)) != NULL) {
    ctor_cwd_ok = 1;
  }
  ctor_rel_ok = read_relative_file(ctor_rel, sizeof(ctor_rel), &ctor_rel_errno);
  ctor_rename_errno = rename_errno("ctor-from.txt", "ctor-to.txt");
}

#ifdef WAFFLE_TEST_PLAIN_MAIN
int main(void) {
  char cwd[256];
  if (getcwd(cwd, sizeof(cwd)) == NULL) return 21;
  puts(cwd);
  return 0;
}
#else
int main(int argc, char **argv) {
  if (!ctor_cwd_ok) {
    return 20;
  }
  char main_cwd[256];
  if (getcwd(main_cwd, sizeof(main_cwd)) == NULL) {
    return 21;
  }
  const char *pwd = getenv("PWD");
  const char *pwd_text = pwd ? pwd : "<unset>";

  if (argc >= 2 && strcmp(argv[1], "--stdout-only") == 0) {
    if (ctor_rel_ok || ctor_rel_errno == 0) {
      return 30;
    }
    if (ctor_rename_errno == 0) {
      return 34;
    }
    if (rename_errno("main-from.txt", "main-to.txt") == 0) {
      return 35;
    }
    int rel_fd = open("rel.txt", O_RDONLY);
    if (rel_fd >= 0) {
      close(rel_fd);
      return 31;
    }
    int abs_fd = open("/fixture", O_RDONLY);
    if (abs_fd >= 0) {
      close(abs_fd);
      return 32;
    }
    __wasi_prestat_t prestat;
    if (__wasi_fd_prestat_get(3, &prestat) != __WASI_ERRNO_BADF) {
      return 33;
    }
    printf(
        "ctor_cwd=%s\nmain_cwd=%s\npwd=%s\nctor_fs_denied=1\nmain_fs_denied=1\n",
        ctor_cwd, main_cwd, pwd_text);
    return 0;
  }

  if (!ctor_rel_ok) {
    return 22;
  }
  char main_rel[64];
  int main_err = 0;
  if (!read_relative_file(main_rel, sizeof(main_rel), &main_err)) {
    return 23;
  }
  int main_rename = rename_errno("main-from.txt", "main-to.txt");
  printf("ctor_cwd=%s\nctor_rel=%s\nctor_rename=%d\nmain_cwd=%s\nmain_rel=%s\n"
         "main_rename=%d\npwd=%s\n",
         ctor_cwd, ctor_rel, ctor_rename_errno, main_cwd, main_rel, main_rename,
         pwd_text);
  if (argc == 4 && strcmp(argv[1], "--rename-cwd") == 0) {
    int cwd_rename = rename_errno(argv[2], argv[3]);
    char moved_cwd[256];
    if (getcwd(moved_cwd, sizeof(moved_cwd)) == NULL) {
      return 24;
    }
    char moved_rel[64];
    int moved_err = 0;
    if (!read_relative_file(moved_rel, sizeof(moved_rel), &moved_err)) {
      return 25;
    }
    int moved_rename = rename_errno("moved-from.txt", "moved-to.txt");
    printf("cwd_rename=%d\nmoved_cwd=%s\nmoved_rel=%s\nmoved_rename=%d\n",
           cwd_rename, moved_cwd, moved_rel, moved_rename);
  }
  return 0;
}

#endif

#ifdef WAFFLE_TEST_EARLY_MAIN
extern int __main_void(void);
extern void __waffle_init_command_cwd(void);

__attribute__((export_name("_start"))) void _start(void) {
  int status = __main_void();
  __waffle_init_command_cwd();
  exit(status);
}
#endif
