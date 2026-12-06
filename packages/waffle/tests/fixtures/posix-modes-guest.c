// POSIX file modes, umask, identity and temporary files through the shared libc.
// `posix-modes CASE DIR` works in the existing directory DIR and prints one line
// per check. The chmod, umask, mkstemp and identity cases print the same lines
// natively on Linux under umask 022; principal and spawn-umask are Waffle-only.
// mkstemp-once makes one temporary file, for hosts that script random_get.
// Built with POSIX_MODES_PLAIN, the program links no Waffle profile and runs the
// `plain` case on stock Preview 1 hosts.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static char path_buffer[4][512];

static const char *at(int slot, const char *dir, const char *name) {
  snprintf(path_buffer[slot], sizeof path_buffer[slot], "%s/%s", dir, name);
  return path_buffer[slot];
}

static const char *error_name(int error) {
  switch (error) {
  case ENOTSUP:
    return "ENOTSUP";
  case ENOSYS:
    return "ENOSYS";
  case ENOENT:
    return "ENOENT";
  case EEXIST:
    return "EEXIST";
  case EINVAL:
    return "EINVAL";
  case EIO:
    return "EIO";
  default:
    return strerror(error);
  }
}

static void fail(const char *what) {
  printf("FAIL %s: %s\n", what, strerror(errno));
  exit(1);
}

static void mode_line(const char *label, const char *path) {
  struct stat st;
  if (stat(path, &st) != 0) fail(label);
  printf("%s %04o\n", label, (unsigned)(st.st_mode & 07777));
}

static void fd_mode_line(const char *label, int fd) {
  struct stat st;
  if (fstat(fd, &st) != 0) fail(label);
  printf("%s %04o\n", label, (unsigned)(st.st_mode & 07777));
}

static int create(const char *path, int flags, mode_t mode) {
  int fd = open(path, flags | O_CREAT | O_WRONLY, mode);
  if (fd < 0) fail(path);
  return fd;
}

static void chmod_case(const char *dir) {
  const char *file = at(0, dir, "file");
  int fd = create(file, O_EXCL, 0644);
  if (chmod(file, 0640) != 0) fail("chmod");
  mode_line("chmod-stat", file);
  fd_mode_line("chmod-fstat", fd);
  if (fchmod(fd, 0600) != 0) fail("fchmod");
  mode_line("fchmod-stat", file);
  fd_mode_line("fchmod-fstat", fd);
  close(fd);
  if (fchmodat(AT_FDCWD, file, 0444, 0) != 0) fail("fchmodat");
  struct stat st;
  if (lstat(file, &st) != 0) fail("lstat");
  printf("fchmodat-lstat %04o regular=%d\n", (unsigned)(st.st_mode & 07777), S_ISREG(st.st_mode));
  int parent = open(dir, O_RDONLY | O_DIRECTORY);
  if (parent < 0) fail("open dir");
  if (fchmodat(parent, "file", 0755, 0) != 0) fail("fchmodat relative");
  if (fstatat(parent, "file", &st, 0) != 0) fail("fstatat");
  printf("fstatat %04o\n", (unsigned)(st.st_mode & 07777));
  const char *sub = at(1, dir, "sub");
  if (mkdir(sub, 0755) != 0) fail("mkdir");
  if (chmod(sub, 0700) != 0) fail("chmod dir");
  if (stat(sub, &st) != 0) fail("stat dir");
  printf("chmod-dir %04o directory=%d\n", (unsigned)(st.st_mode & 07777), S_ISDIR(st.st_mode));
  const char *link = at(2, dir, "link");
  if (symlink("file", link) != 0) fail("symlink");
  if (lstat(link, &st) != 0) fail("lstat link");
  printf("symlink-lstat %04o link=%d\n", (unsigned)(st.st_mode & 07777), S_ISLNK(st.st_mode));
  if (chmod(link, 0600) != 0) fail("chmod through link");
  mode_line("chmod-follows-link", file);
  int refused = fchmodat(AT_FDCWD, link, 0644, AT_SYMLINK_NOFOLLOW);
  printf("fchmodat-nofollow-link %d %s\n", refused, refused == 0 ? "ok" : error_name(errno));
  int missing = chmod(at(3, dir, "missing"), 0600);
  printf("chmod-missing %d %s\n", missing, error_name(errno));
  close(parent);
}

static void umask_case(const char *dir) {
  printf("umask-initial %04o\n", (unsigned)umask(027));
  int fd = create(at(0, dir, "u027-0666"), 0, 0666);
  fd_mode_line("open-0666-umask-027", fd);
  close(fd);
  mode_line("open-0666-umask-027-stat", path_buffer[0]);
  fd = create(at(0, dir, "u027-0755"), O_EXCL, 0755);
  fd_mode_line("open-excl-0755-umask-027", fd);
  close(fd);
  if (mkdir(at(0, dir, "d027"), 0777) != 0) fail("mkdir");
  mode_line("mkdir-0777-umask-027", path_buffer[0]);
  int parent = open(dir, O_RDONLY | O_DIRECTORY);
  if (parent < 0) fail("open dir");
  fd = openat(parent, "at027", O_CREAT | O_WRONLY, 0600);
  if (fd < 0) fail("openat");
  fd_mode_line("openat-0600-umask-027", fd);
  close(fd);
  if (mkdirat(parent, "dat027", 0750) != 0) fail("mkdirat");
  mode_line("mkdirat-0750-umask-027", at(0, dir, "dat027"));
  close(parent);
  // O_CREAT through a dangling symbolic link creates its target with the mode.
  if (symlink("dangle-target", at(0, dir, "dangle")) != 0) fail("symlink dangling");
  fd = create(path_buffer[0], 0, 0666);
  close(fd);
  mode_line("open-dangling-link-target-0666-umask-027", at(0, dir, "dangle-target"));
  // O_CREAT on an existing file leaves its mode alone.
  fd = create(at(0, dir, "u027-0666"), 0, 0600);
  fd_mode_line("open-existing-keeps", fd);
  close(fd);
  printf("umask-previous %04o\n", (unsigned)umask(0));
  fd = create(at(0, dir, "u000-0666"), O_TRUNC, 0666);
  fd_mode_line("open-0666-umask-000", fd);
  close(fd);
  if (mkdir(at(0, dir, "d000"), 0777) != 0) fail("mkdir 000");
  mode_line("mkdir-0777-umask-000", path_buffer[0]);
  umask(077);
  fd = create(at(0, dir, "u077-0666"), O_EXCL, 0666);
  fd_mode_line("open-0666-umask-077", fd);
  close(fd);
  if (mkdir(at(0, dir, "d077"), 0666) != 0) fail("mkdir 077");
  mode_line("mkdir-0666-umask-077", path_buffer[0]);
  FILE *file = fopen(at(0, dir, "fopen077"), "w");
  if (!file) fail("fopen");
  fclose(file);
  mode_line("fopen-umask-077", path_buffer[0]);
  fd = creat(at(0, dir, "creat077"), 0644);
  if (fd < 0) fail("creat");
  close(fd);
  mode_line("creat-0644-umask-077", path_buffer[0]);
  umask(022);
  fd = create(at(0, dir, "u022-0666"), 0, 0666);
  fd_mode_line("open-0666-umask-022", fd);
  close(fd);
  if (mkdir(at(0, dir, "d022"), 0777) != 0) fail("mkdir 022");
  mode_line("mkdir-0777-umask-022", path_buffer[0]);
}

static int unique_name(const char *a, const char *b, const char *c) {
  return strcmp(a, b) != 0 && strcmp(a, c) != 0 && strcmp(b, c) != 0;
}

static void mkstemp_case(const char *dir) {
  char names[3][512];
  for (int i = 0; i < 3; i++) {
    snprintf(names[i], sizeof names[i], "%s/tmp.XXXXXX", dir);
    int fd = mkstemp(names[i]);
    if (fd < 0) fail("mkstemp");
    if (write(fd, "x", 1) != 1) fail("write");
    printf("mkstemp-%d template-replaced=%d", i, strstr(names[i], "XXXXXX") == NULL);
    fd_mode_line("", fd);
    close(fd);
  }
  printf("mkstemp-unique %d\n", unique_name(names[0], names[1], names[2]));
  char ostemp[512];
  snprintf(ostemp, sizeof ostemp, "%s/os.XXXXXX", dir);
  int fd = mkostemp(ostemp, O_APPEND);
  if (fd < 0) fail("mkostemp");
  printf("mkostemp-append %d", (fcntl(fd, F_GETFL) & O_APPEND) != 0);
  fd_mode_line("", fd);
  close(fd);
  char temp_dir[512];
  snprintf(temp_dir, sizeof temp_dir, "%s/dir.XXXXXX", dir);
  if (!mkdtemp(temp_dir)) fail("mkdtemp");
  mode_line("mkdtemp", temp_dir);
  char bad[] = "no-placeholder";
  int invalid = mkstemp(bad);
  printf("mkstemp-invalid %d %s\n", invalid, error_name(errno));
}

// One mkstemp in DIR. Prints the file's name, or the error and the restored template.
static void mkstemp_once_case(const char *dir) {
  char name[512];
  snprintf(name, sizeof name, "%s/once.XXXXXX", dir);
  int fd = mkstemp(name);
  const char *base = strrchr(name, '/') + 1;
  if (fd < 0) {
    printf("mkstemp-once -1 %s %s\n", error_name(errno), base);
    return;
  }
  printf("mkstemp-once %s\n", base);
  close(fd);
}

// getpwnam_r for NAME, or getpwuid_r for the caller when NAME is NULL.
static int lookup_r(const char *name, struct passwd *entry, char *buf, size_t size,
                    struct passwd **result) {
  if (name) return getpwnam_r(name, entry, buf, size, result);
  return getpwuid_r(getuid(), entry, buf, size, result);
}

// TEXT is a string that starts and ends inside BUF.
static int inside(const char *text, const char *buf, size_t size) {
  if (text < buf || text >= buf + size) return 0;
  return memchr(text, 0, (size_t)(buf + size - text)) != NULL;
}

static int self_contained(const struct passwd *entry, const char *buf, size_t size) {
  return inside(entry->pw_name, buf, size) && inside(entry->pw_passwd, buf, size) &&
         inside(entry->pw_gecos, buf, size) && inside(entry->pw_dir, buf, size) &&
         inside(entry->pw_shell, buf, size);
}

// The smallest buffer the lookup accepts. Every smaller one must fail with ERANGE and no
// result, and the accepted result must keep all of its strings in the buffer; otherwise 0.
static size_t exact_size(const char *name) {
  for (size_t size = 1; size <= 4096; size++) {
    char *buf = malloc(size);
    struct passwd entry, *result = NULL;
    int error = lookup_r(name, &entry, buf, size, &result);
    int whole = error == 0 && result == &entry && self_contained(&entry, buf, size);
    free(buf);
    if (error == 0) return whole ? size : 0;
    if (error != ERANGE || result) return 0;
  }
  return 0;
}

static void identity_case(const char *dir) {
  printf("uid-matches-euid %d\n", getuid() == geteuid());
  printf("gid-matches-egid %d\n", getgid() == getegid());
  struct passwd *pw = getpwuid(getuid());
  if (!pw) fail("getpwuid");
  printf("getpwuid-uid %d\n", pw->pw_uid == getuid());
  printf("getpwuid-home-absolute %d\n", pw->pw_dir[0] == '/');
  char name[256];
  snprintf(name, sizeof name, "%s", pw->pw_name);
  struct passwd *named = getpwnam(name);
  printf("getpwnam-uid %d\n", named && named->pw_uid == getuid());
  struct passwd entry, *result = NULL;
  char buffer[1024];
  int found = getpwuid_r(getuid(), &entry, buffer, sizeof buffer, &result);
  printf("getpwuid_r %d %d\n", found, result == &entry);
  printf("getpwuid_r-name %d\n", result && strcmp(entry.pw_name, name) == 0);
  char tiny[1];
  int small = getpwuid_r(getuid(), &entry, tiny, sizeof tiny, &result);
  printf("getpwuid_r-small %s\n", small == ERANGE && !result ? "ERANGE" : "unexpected");
  printf("getpwuid_r-exact %d\n", exact_size(NULL) > 0);
  printf("getpwnam_r-exact %d\n", exact_size(name) > 0);
  int fd = create(at(0, dir, "owned"), O_EXCL, 0644);
  struct stat st;
  if (fstat(fd, &st) != 0) fail("fstat owned");
  printf("owner-is-caller %d %d\n", st.st_uid == getuid(), st.st_gid == getgid());
  close(fd);
}

static void principal_case(void) {
  struct passwd *pw = getpwuid(getuid());
  printf("principal uid=%u gid=%u name=%s dir=%s shell=%s\n", (unsigned)getuid(), (unsigned)getgid(),
         pw ? pw->pw_name : "?", pw ? pw->pw_dir : "?", pw ? pw->pw_shell : "?");
  printf("getpwuid-other %d\n", getpwuid(0) == NULL);
  printf("getpwnam-other %d\n", getpwnam("root") == NULL);
  // "user", "x", "", $HOME and "/bin/sh", each with its terminator.
  printf("getpwuid_r-size %zu getpwnam_r-size %zu\n", exact_size(NULL), exact_size("user"));
}

static void report_umask(const char *dir, const char *label) {
  mode_t mask = umask(0);
  umask(mask);
  int fd = create(at(0, dir, label), O_EXCL, 0666);
  struct stat st;
  if (fstat(fd, &st) != 0) fail("fstat report");
  close(fd);
  printf("%s umask=%04o created=%04o\n", label, (unsigned)mask, (unsigned)(st.st_mode & 07777));
}

// A program linked without Waffle's profile keeps stock Preview 1: no modes to
// change, a fixed 022 umask, and the host's default creation modes, which the
// test reads from the host.
static void plain_case(const char *dir) {
  int fd = create(at(0, dir, "plain"), O_EXCL, 0600);
  int changed = fchmod(fd, 0640);
  printf("plain-fchmod %d %s\n", changed, error_name(errno));
  close(fd);
  changed = chmod(path_buffer[0], 0640);
  printf("plain-chmod %d %s\n", changed, error_name(errno));
  printf("plain-umask %04o %04o\n", (unsigned)umask(077), (unsigned)umask(022));
  struct stat st;
  if (stat(path_buffer[0], &st) != 0) fail("plain stat");
  printf("plain-stat regular=%d\n", S_ISREG(st.st_mode));
  if (mkdir(at(0, dir, "plain-dir"), 0700) != 0) fail("plain mkdir");
  char name[512];
  snprintf(name, sizeof name, "%s/plain.XXXXXX", dir);
  fd = mkstemp(name);
  printf("plain-mkstemp %d\n", fd >= 0);
  snprintf(name, sizeof name, "%s/plain-dir.XXXXXX", dir);
  printf("plain-mkdtemp %d\n", mkdtemp(name) != NULL);
  printf("plain-uid %u\n", (unsigned)getuid());
}

#if defined(__wasi__) && !defined(POSIX_MODES_PLAIN)
__attribute__((import_module("runtime_proc"), import_name("spawn")))
extern int32_t waffle_spawn(const char *json, uint32_t length);
__attribute__((import_module("runtime_proc"), import_name("job_of")))
extern int32_t waffle_job_of(int32_t pid);
__attribute__((import_module("runtime_proc"), import_name("wait_job")))
extern int32_t waffle_wait_job(int32_t job, int32_t flags, uint64_t *out);
__attribute__((import_module("runtime_proc"), import_name("exec")))
extern int32_t waffle_exec(const char *json, uint32_t length);

// A request running this program as `report-umask DIR LABEL [MASK THEN NEXT]`, sharing
// stdout. Requests carry no umask: a child starts with its parent's live mask. Exec requests
// carry no job and list the root preopen, which exec otherwise closes.
static int reporter_request(char *json, size_t size, const char *executable, const char *self,
                            const char *dir, const char *label, const char *then, int spawn) {
  return snprintf(json, size,
                  "{\"executable\":\"%s\",\"argv\":[\"%s\",\"report-umask\",\"%s\",\"%s\"%s],"
                  "\"env\":{},\"cwd\":\"/\",%s"
                  "\"fds\":[{\"child\":1,\"parent\":1},{\"child\":2,\"parent\":2}%s]}",
                  executable, self, dir, label, then, spawn ? "\"job\":-1," : "",
                  spawn ? "" : ",{\"child\":3,\"parent\":3}");
}

// Spawns a reporter and waits for it. `then` adds `,"MASK","spawn","LABEL"` or the exec form.
static void spawn_reporter(const char *self, const char *dir, const char *label,
                           const char *then) {
  char json[1536];
  int length = reporter_request(json, sizeof json, self, self, dir, label, then, 1);
  fflush(stdout);
  int32_t pid = waffle_spawn(json, (uint32_t)length);
  if (pid <= 0) {
    printf("FAIL spawn %d\n", pid);
    exit(1);
  }
  uint64_t status = 1;
  int32_t job = waffle_job_of(pid);
  while (waffle_wait_job(job, 0, &status) == -27) {
  }
  if (status != 0) {
    printf("FAIL child status %llu\n", (unsigned long long)status);
    exit(1);
  }
}

// The filesystem kernel keeps one live umask per process. A spawned child starts with its
// parent's live mask, exec keeps it, and a failed exec leaves it alone.
static void spawn_umask_case(const char *self, const char *dir) {
  report_umask(dir, "parent-initial");
  umask(027);
  spawn_reporter(self, dir, "child-inherits-027", "");
  spawn_reporter(self, dir, "child-before-077", ",\"077\",\"spawn\",\"grandchild-inherits-077\"");
  spawn_reporter(self, dir, "exec-source-before-007", ",\"007\",\"exec\",\"exec-keeps-007\"");
  umask(037);
  char json[1536];
  int length =
      reporter_request(json, sizeof json, "/bin/missing", self, dir, "never", "", 0);
  fflush(stdout);
  int32_t failed = waffle_exec(json, (uint32_t)length);
  printf("failed-exec %d\n", failed < 0);
  report_umask(dir, "after-failed-exec");
}

// After reporting, set the umask to MASK (octal), then spawn or exec this program as one more
// reporter.
static void report_then(const char *self, const char *dir, const char *mask, const char *then,
                        const char *label) {
  umask((mode_t)strtoul(mask, NULL, 8));
  if (strcmp(then, "spawn") == 0) {
    spawn_reporter(self, dir, label, "");
    return;
  }
  char json[1536];
  int length = reporter_request(json, sizeof json, self, self, dir, label, "", 0);
  fflush(stdout);
  int32_t result = waffle_exec(json, (uint32_t)length);
  printf("FAIL exec %d\n", result);
  exit(1);
}
#endif

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: posix-modes CASE DIR [LABEL]\n");
    return 2;
  }
  const char *mode = argv[1], *dir = argv[2];
  if (strcmp(mode, "chmod") == 0) chmod_case(dir);
  else if (strcmp(mode, "umask") == 0) umask_case(dir);
  else if (strcmp(mode, "mkstemp") == 0) mkstemp_case(dir);
  else if (strcmp(mode, "identity") == 0) identity_case(dir);
  else if (strcmp(mode, "principal") == 0) principal_case();
  else if (strcmp(mode, "mkstemp-once") == 0) mkstemp_once_case(dir);
  else if (strcmp(mode, "plain") == 0) plain_case(dir);
  else if (strcmp(mode, "report-umask") == 0 && argc == 4) report_umask(dir, argv[3]);
#if defined(__wasi__) && !defined(POSIX_MODES_PLAIN)
  else if (strcmp(mode, "report-umask") == 0 && argc == 7) {
    report_umask(dir, argv[3]);
    report_then(argv[0], dir, argv[4], argv[5], argv[6]);
  } else if (strcmp(mode, "spawn-umask") == 0) spawn_umask_case(argv[0], dir);
#endif
  else {
    fprintf(stderr, "unknown case %s\n", mode);
    return 2;
  }
  return 0;
}
