// Compare anonymous pipe metadata and a child's inherited FIFO stdin with Linux.
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "libc-fixture.h"

extern char **environ;

static void report(const char *label, int fd) {
  struct stat st;
  check(fstat(fd, &st) == 0, label);
  say("%s fifo=%d regular=%d socket=%d char=%d\n", label, S_ISFIFO(st.st_mode),
      S_ISREG(st.st_mode), S_ISSOCK(st.st_mode), S_ISCHR(st.st_mode));
}

static pid_t spawn_reader(char *self, char *mode, int ends[2]) {
  posix_spawn_file_actions_t actions;
  check(posix_spawn_file_actions_init(&actions) == 0, "file actions");
  check(posix_spawn_file_actions_adddup2(&actions, ends[0], 0) == 0, "adddup2");
  if (ends[0] != STDIN_FILENO)
    check(posix_spawn_file_actions_addclose(&actions, ends[0]) == 0, "addclose read");
  check(posix_spawn_file_actions_addclose(&actions, ends[1]) == 0, "addclose write");
  char *child_argv[] = {self, mode, NULL};
  pid_t child;
  check(posix_spawn(&child, self, &actions, NULL, child_argv, environ) == 0, "posix_spawn");
  posix_spawn_file_actions_destroy(&actions);
  return child;
}

static const char payload[] = "fifo-stdin";

static void read_fifo(const char *label) {
  char data[sizeof payload - 1];
  size_t used = 0;
  while (used < sizeof data) {
    ssize_t n = read(STDIN_FILENO, data + used, sizeof data - used);
    check(n > 0, "read FIFO stdin");
    used += (size_t)n;
  }
  check(memcmp(data, payload, sizeof data) == 0, "FIFO payload");
  check(read(STDIN_FILENO, data, 1) == 0, "FIFO EOF");
  say("%s: payload and EOF\n", label);
}

static void fifo_stdin(char *self) {
  const char *path = "stdin.fifo";
  check(mkfifo(path, 0600) == 0, "mkfifo");
  int ends[2];
  ends[0] = open(path, O_RDONLY | O_NONBLOCK);
  check(ends[0] >= 0, "open FIFO reader");
  ends[1] = open(path, O_WRONLY | O_NONBLOCK);
  check(ends[1] >= 0, "open FIFO writer");
  // Only the inherited descriptor can reach the FIFO after unlink.
  check(unlink(path) == 0, "unlink open FIFO");
  check(fcntl(ends[0], F_SETFL, 0) == 0, "blocking FIFO reader");

  pid_t child = spawn_reader(self, "fifo", ends);
  check(close(ends[0]) == 0, "close parent reader");
  check(write(ends[1], payload, sizeof payload - 1) == sizeof payload - 1, "write FIFO");
  check(close(ends[1]) == 0, "close last FIFO writer");
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0,
        "wait FIFO child");
}

// The first action releases the writer. Neither end can open until its peer arrives.
static const char fifo_path[] = "staged.fifo";
static const char before[] = "before-open";
static const char after[] = "after-open";

static void late_writer(void) {
  struct stat st;
  while (stat(before, &st) != 0) {
    check(errno == ENOENT, "wait for first file action");
    usleep(1000);
  }
  check(stat(after, &st) == -1 && errno == ENOENT, "later action ran before writer");
  int fd = open(fifo_path, O_WRONLY);
  check(fd >= 0, "late FIFO writer");
  check(write(fd, payload, sizeof payload - 1) == sizeof payload - 1, "late write");
  check(close(fd) == 0, "late close");
}

static void staged_stdin(char *self) {
  check(mkfifo(fifo_path, 0600) == 0, "staged mkfifo");
  posix_spawn_file_actions_t actions;
  check(posix_spawn_file_actions_init(&actions) == 0, "staged actions");
  int flags = O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC;
  check(posix_spawn_file_actions_addopen(&actions, 6, before, flags, 0600) == 0,
        "before FIFO");
  check(posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, fifo_path, O_RDONLY, 0) == 0,
        "FIFO action");
  check(posix_spawn_file_actions_addopen(&actions, 7, after, flags, 0600) == 0,
        "after FIFO");

  pid_t writer, reader;
  char *send[] = {self, "writer", NULL};
  char *receive[] = {self, "staged", NULL};
  check(posix_spawn(&writer, self, NULL, NULL, send, environ) == 0, "spawn writer");
  int rc = posix_spawn(&reader, self, &actions, NULL, receive, environ);
  posix_spawn_file_actions_destroy(&actions);
  if (rc) kill(writer, SIGKILL);
  int status;
  check(waitpid(writer, &status, 0) == writer, "reap writer");
  if (rc) errno = rc;
  check(rc == 0, "spawn FIFO reader");
  check(WIFEXITED(status) && WEXITSTATUS(status) == 0, "writer exit");
  check(waitpid(reader, &status, 0) == reader && WIFEXITED(status) && WEXITSTATUS(status) == 0,
        "reader exit");
  check(unlink(before) == 0 && unlink(after) == 0 && unlink(fifo_path) == 0,
        "ordered file actions");
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "child") == 0) {
    report("child-stdin", 0);
    return 0;
  }
  if (argc > 1 && strcmp(argv[1], "fifo") == 0) {
    read_fifo("named FIFO stdin");
    return 0;
  }
  if (argc > 1 && strcmp(argv[1], "writer") == 0) {
    late_writer();
    return 0;
  }
  if (argc > 1 && strcmp(argv[1], "staged") == 0) {
    read_fifo("staged FIFO stdin");
    return 0;
  }
  int ends[2];
  check(pipe(ends) == 0, "pipe");
  report("pipe-read", ends[0]);
  report("pipe-write", ends[1]);

  pid_t child = spawn_reader(argv[0], "child", ends);
  check(close(ends[0]) == 0 && close(ends[1]) == 0, "close ends");

  int status;
  check(waitpid(child, &status, 0) == child, "waitpid");
  say("child exited=%d code=%d\n", WIFEXITED(status), WEXITSTATUS(status));
  fifo_stdin(argv[0]);
  staged_stdin(argv[0]);
  return 0;
}
