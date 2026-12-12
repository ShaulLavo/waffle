// Compare anonymous pipe metadata and a child's inherited FIFO stdin with Linux.
#include <fcntl.h>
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

static void read_fifo(void) {
  char data[sizeof payload - 1];
  size_t used = 0;
  while (used < sizeof data) {
    ssize_t n = read(STDIN_FILENO, data + used, sizeof data - used);
    check(n > 0, "read FIFO stdin");
    used += (size_t)n;
  }
  check(memcmp(data, payload, sizeof data) == 0, "FIFO payload");
  check(read(STDIN_FILENO, data, 1) == 0, "FIFO EOF");
  say("named FIFO stdin: payload and EOF\n");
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

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "child") == 0) {
    report("child-stdin", 0);
    return 0;
  }
  if (argc > 1 && strcmp(argv[1], "fifo") == 0) {
    read_fifo();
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
  return 0;
}
