// Final-link C proof for Waffle's shared Preview 1 command-cwd CRT startup.
// Intentionally declares no runtime_proc.cwd import, calls no chdir(), and
// never reads PWD to set the working directory.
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
  printf("ctor_cwd=%s\nctor_rel=%s\nmain_cwd=%s\nmain_rel=%s\npwd=%s\n",
         ctor_cwd, ctor_rel, main_cwd, main_rel, pwd_text);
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
