#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t alrm_count = 0;
static volatile sig_atomic_t alrm_default_timer_active = 0;
static volatile sig_atomic_t alrm_default_timer_id = 0;
static volatile sig_atomic_t alrm_default_timer_matched = 0;
static volatile sig_atomic_t slow_handler_busy_ms = 0;

static volatile sig_atomic_t usr1_user_count = 0;
static volatile sig_atomic_t usr1_timer_a_count = 0;
static volatile sig_atomic_t usr1_timer_b_count = 0;
static volatile sig_atomic_t usr1_timer_abstime_count = 0;
static volatile sig_atomic_t usr1_timer_a_overrun = -1;
static volatile sig_atomic_t usr1_timer_b_overrun = -1;
static timer_t g_timer_a;
static timer_t g_timer_b;

static int64_t mono_now_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) _exit(91);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void spin_ms(int ms) {
  int64_t end = mono_now_ms() + ms;
  while (mono_now_ms() < end) {
  }
}

static void on_sigalrm(int sig, siginfo_t *info, void *uctx) {
  (void)sig;
  (void)uctx;
  alrm_count++;
  if (info != NULL && alrm_default_timer_active && info->si_code == SI_TIMER &&
      info->si_value.sival_int == alrm_default_timer_id) {
    alrm_default_timer_matched++;
  }
  if (slow_handler_busy_ms > 0) {
    int ms = slow_handler_busy_ms;
    slow_handler_busy_ms = 0;
    spin_ms(ms);
  }
}

static void on_sigusr1(int sig, siginfo_t *info, void *uctx) {
  (void)sig;
  (void)uctx;
  if (info == NULL) return;
  if (info->si_code == SI_USER) {
    usr1_user_count++;
    return;
  }
  if (info->si_code == SI_TIMER) {
    int val = info->si_value.sival_int;
    if (val == 101) {
      usr1_timer_a_count++;
      if (usr1_timer_a_count == 1) {
        usr1_timer_a_overrun = timer_getoverrun(g_timer_a);
      }
    } else if (val == 202) {
      usr1_timer_b_count++;
      if (usr1_timer_b_count == 1) {
        usr1_timer_b_overrun = timer_getoverrun(g_timer_b);
      }
    } else if (val == 7777) {
      usr1_timer_abstime_count++;
    }
  }
}

static void install_handler(int sig, void (*fn)(int, siginfo_t *, void *), int flags) {
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_sigaction = fn;
  sa.sa_flags = SA_SIGINFO | flags;
  sigemptyset(&sa.sa_mask);
  if (sigaction(sig, &sa, NULL) != 0) _exit(92);
}

static void block_signal(int sig, sigset_t *oldmask) {
  sigset_t blk;
  sigemptyset(&blk);
  sigaddset(&blk, sig);
  if (sigprocmask(SIG_BLOCK, &blk, oldmask) != 0) _exit(93);
}

static void wait_while_blocked(
    int sig,
    const sigset_t *oldmask,
    volatile sig_atomic_t *counter,
    int target) {
  sigset_t waitmask = *oldmask;
  sigdelset(&waitmask, sig);
  while (*counter < target) {
    sigsuspend(&waitmask);
  }
}

static void drain_pending_blocked(int sig, const sigset_t *oldmask) {
  sigset_t pend;
  sigset_t waitmask = *oldmask;
  sigdelset(&waitmask, sig);
  for (;;) {
    sigemptyset(&pend);
    if (sigpending(&pend) != 0) _exit(95);
    if (sigismember(&pend, sig) != 1) break;
    sigsuspend(&waitmask);
  }
}

static void wait_blocked_until(
    int sig,
    const sigset_t *oldmask,
    volatile sig_atomic_t *counter,
    int target) {
  wait_while_blocked(sig, oldmask, counter, target);
  if (sigprocmask(SIG_SETMASK, oldmask, NULL) != 0) _exit(94);
}

static int run_after_exec(const char *old_tid_str) {
  /* SIGALRM was blocked before arming ITIMER_REAL prior to execv so it can never be lost or
   * kill this process before our handler is installed. */
  struct itimerval cur;
  memset(&cur, 0, sizeof(cur));
  if (getitimer(ITIMER_REAL, &cur) != 0) _exit(81);
  sigset_t pend;
  sigemptyset(&pend);
  if (sigpending(&pend) != 0) _exit(82);
  int survived =
      (cur.it_value.tv_sec > 0 || cur.it_value.tv_usec > 0 || sigismember(&pend, SIGALRM) == 1)
          ? 1
          : 0;

  /* Verify old POSIX timer ID was deleted across exec. */
  long old_id = strtol(old_tid_str, NULL, 10);
  timer_t old_tid = (timer_t)(intptr_t)old_id;
  struct itimerspec ts;
  int old_posix_err = (timer_gettime(old_tid, &ts) == -1 && errno == EINVAL) ? 1 : 0;

  /* Install handler and atomically unmask to catch the ORIGINAL surviving ITIMER_REAL. */
  install_handler(SIGALRM, on_sigalrm, 0);
  alrm_count = 0;
  sigset_t empty;
  sigemptyset(&empty);
  while (alrm_count == 0) {
    sigsuspend(&empty);
  }
  if (sigprocmask(SIG_SETMASK, &empty, NULL) != 0) _exit(83);
  printf(
      "exec: itimer_survived=%d sigalrm_fired=%d posix_wiped=%d\n",
      survived,
      alrm_count > 0 ? 1 : 0,
      old_posix_err);
  fflush(stdout);
  return 0;
}

int main(int argc, char **argv) {
  if (argc >= 3 && strcmp(argv[1], "--after-exec") == 0) {
    return run_after_exec(argv[2]);
  }

  install_handler(SIGALRM, on_sigalrm, 0);
  install_handler(SIGUSR1, on_sigusr1, 0);

  /* 1. alarm() + getitimer/setitimer(ITIMER_REAL) */
  unsigned int a0 = alarm(5);
  struct itimerval cur;
  if (getitimer(ITIMER_REAL, &cur) != 0) _exit(10);
  int armed_after_alarm = (cur.it_value.tv_sec > 0 || cur.it_value.tv_usec > 0) ? 1 : 0;
  unsigned int a1 = alarm(0);
  unsigned int a2 = alarm(0);

  sigset_t oldmask;
  block_signal(SIGALRM, &oldmask);
  alrm_count = 0;
  struct itimerval periodic = {{0, 25000}, {0, 25000}};
  if (setitimer(ITIMER_REAL, &periodic, NULL) != 0) _exit(11);
  wait_while_blocked(SIGALRM, &oldmask, &alrm_count, 2);
  struct itimerval zero_it = {{0, 0}, {0, 0}};
  if (setitimer(ITIMER_REAL, &zero_it, NULL) != 0) _exit(12);
  drain_pending_blocked(SIGALRM, &oldmask);
  int periodic_ge2 = (alrm_count >= 2) ? 1 : 0;
  if (sigprocmask(SIG_SETMASK, &oldmask, NULL) != 0) _exit(13);
  printf(
      "itimer: a0=%u armed=%d a1_pos=%d a2=%u periodic_ge2=%d\n",
      a0,
      armed_after_alarm,
      a1 > 0 ? 1 : 0,
      a2,
      periodic_ge2);

  /* 2. POSIX timer_create (NULL sigevent -> SIGALRM, SIGEV_NONE, TIMER_ABSTIME) */
  block_signal(SIGALRM, &oldmask);
  alrm_count = 0;
  alrm_default_timer_matched = 0;
  timer_t t_def;
  if (timer_create(CLOCK_MONOTONIC, NULL, &t_def) != 0) _exit(20);
  alrm_default_timer_id = (sig_atomic_t)(intptr_t)t_def;
  alrm_default_timer_active = 1;
  struct itimerspec spec_def = {{0, 0}, {0, 20000000}};
  if (timer_settime(t_def, 0, &spec_def, NULL) != 0) _exit(21);
  wait_blocked_until(SIGALRM, &oldmask, &alrm_default_timer_matched, 1);
  alrm_default_timer_active = 0;
  int def_ok = (alrm_default_timer_matched == 1) ? 1 : 0;
  if (timer_delete(t_def) != 0) _exit(22);

  /* SIGEV_NONE arms and expires silently without signal */
  struct sigevent sev_none;
  memset(&sev_none, 0, sizeof(sev_none));
  sev_none.sigev_notify = SIGEV_NONE;
  timer_t t_none;
  if (timer_create(CLOCK_MONOTONIC, &sev_none, &t_none) != 0) _exit(23);
  /* Read the armed state from a long one-shot, so a slow call between timer_settime and
   * timer_gettime cannot let it expire first, then re-arm a short one-shot to expire. */
  struct itimerspec spec_none_long = {{0, 0}, {5, 0}};
  if (timer_settime(t_none, 0, &spec_none_long, NULL) != 0) _exit(24);
  struct itimerspec q_none;
  if (timer_gettime(t_none, &q_none) != 0) _exit(25);
  int none_armed = (q_none.it_value.tv_sec > 0 || q_none.it_value.tv_nsec > 0) ? 1 : 0;
  struct itimerspec spec_none = {{0, 0}, {0, 15000000}};
  if (timer_settime(t_none, 0, &spec_none, NULL) != 0) _exit(32);
  struct timespec wait30 = {0, 35000000};
  while (nanosleep(&wait30, &wait30) == -1 && errno == EINTR) {
  }
  if (timer_gettime(t_none, &q_none) != 0) _exit(26);
  int none_disarmed = (q_none.it_value.tv_sec == 0 && q_none.it_value.tv_nsec == 0) ? 1 : 0;
  if (timer_delete(t_none) != 0) _exit(27);

  /* TIMER_ABSTIME on CLOCK_MONOTONIC */
  block_signal(SIGUSR1, &oldmask);
  usr1_timer_abstime_count = 0;
  struct sigevent sev_abs;
  memset(&sev_abs, 0, sizeof(sev_abs));
  sev_abs.sigev_notify = SIGEV_SIGNAL;
  sev_abs.sigev_signo = SIGUSR1;
  sev_abs.sigev_value.sival_int = 7777;
  timer_t t_abs;
  if (timer_create(CLOCK_MONOTONIC, &sev_abs, &t_abs) != 0) _exit(28);
  struct timespec now_ts;
  if (clock_gettime(CLOCK_MONOTONIC, &now_ts) != 0) _exit(29);
  struct itimerspec abs_spec = {{0, 0}, {now_ts.tv_sec, now_ts.tv_nsec + 25000000}};
  if (abs_spec.it_value.tv_nsec >= 1000000000) {
    abs_spec.it_value.tv_sec += 1;
    abs_spec.it_value.tv_nsec -= 1000000000;
  }
  if (timer_settime(t_abs, TIMER_ABSTIME, &abs_spec, NULL) != 0) _exit(30);
  wait_blocked_until(SIGUSR1, &oldmask, &usr1_timer_abstime_count, 1);
  if (timer_delete(t_abs) != 0) _exit(31);
  printf(
      "posix: default_ok=%d none_armed=%d none_disarmed=%d abstime_ok=%d\n",
      def_ok,
      none_armed,
      none_disarmed,
      usr1_timer_abstime_count == 1 ? 1 : 0);

  /* 3. Two POSIX timers + kill(self, SIGUSR1) while blocked: SI_USER + 2 SI_TIMER + overrun */
  block_signal(SIGUSR1, &oldmask);

  struct sigevent sev_a;
  memset(&sev_a, 0, sizeof(sev_a));
  sev_a.sigev_notify = SIGEV_SIGNAL;
  sev_a.sigev_signo = SIGUSR1;
  sev_a.sigev_value.sival_int = 101;
  if (timer_create(CLOCK_MONOTONIC, &sev_a, &g_timer_a) != 0) _exit(41);

  struct sigevent sev_b;
  memset(&sev_b, 0, sizeof(sev_b));
  sev_b.sigev_notify = SIGEV_SIGNAL;
  sev_b.sigev_signo = SIGUSR1;
  sev_b.sigev_value.sival_int = 202;
  if (timer_create(CLOCK_MONOTONIC, &sev_b, &g_timer_b) != 0) _exit(42);

  if (kill(getpid(), SIGUSR1) != 0) _exit(43);
  struct itimerspec spec_a = {{0, 15000000}, {0, 15000000}};
  struct itimerspec spec_b = {{0, 0}, {0, 20000000}};
  if (timer_settime(g_timer_a, 0, &spec_a, NULL) != 0) _exit(44);
  if (timer_settime(g_timer_b, 0, &spec_b, NULL) != 0) _exit(45);

  struct timespec wait_ov = {0, 140000000};
  while (clock_nanosleep(CLOCK_MONOTONIC, 0, &wait_ov, &wait_ov) == EINTR) {
  }
  if (sigprocmask(SIG_SETMASK, &oldmask, NULL) != 0) _exit(46);
  struct itimerspec dis = {{0, 0}, {0, 0}};
  if (timer_settime(g_timer_a, 0, &dis, NULL) != 0) _exit(47);
  if (timer_delete(g_timer_a) != 0) _exit(48);
  if (timer_delete(g_timer_b) != 0) _exit(49);
  printf(
      "coexist: user=%d timer_a_ge1=%d timer_b=%d a_overrun_ge1=%d b_overrun=%d\n",
      (int)usr1_user_count,
      usr1_timer_a_count >= 1 ? 1 : 0,
      (int)usr1_timer_b_count,
      usr1_timer_a_overrun >= 1 ? 1 : 0,
      (int)usr1_timer_b_overrun);

  /* 4. Interruptible nanosleep / clock_nanosleep / sleep / usleep */
  install_handler(SIGALRM, on_sigalrm, SA_RESTART);
  alrm_count = 0;
  /* rem is taken before the handler runs: about 975 ms less delivery delay, against at most
   * 575 ms if it were taken after the 400 ms handler, so 700 leaves room for a slow runner. */
  slow_handler_busy_ms = 400;
  struct itimerval arm_sleep = {{0, 0}, {0, 25000}};
  if (setitimer(ITIMER_REAL, &arm_sleep, NULL) != 0) _exit(50);
  struct timespec req_ns = {1, 0};
  struct timespec rem_ns = {0, 0};
  int ns_rc = nanosleep(&req_ns, &rem_ns);
  int ns_err = errno;
  int64_t rem_ms = (int64_t)rem_ns.tv_sec * 1000 + rem_ns.tv_nsec / 1000000;
  int rem_pre_dispatch = (rem_ms >= 700) ? 1 : 0;

  /* TIMER_ABSTIME leaves rem sentinel untouched on EINTR */
  alrm_count = 0;
  struct timespec abs_req;
  if (clock_gettime(CLOCK_MONOTONIC, &abs_req) != 0) _exit(51);
  abs_req.tv_nsec += 250000000;
  if (abs_req.tv_nsec >= 1000000000) {
    abs_req.tv_sec += 1;
    abs_req.tv_nsec -= 1000000000;
  }
  struct timespec abs_rem = {123, 456};
  if (setitimer(ITIMER_REAL, &arm_sleep, NULL) != 0) _exit(52);
  int abs_rc = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &abs_req, &abs_rem);
  int abs_rem_untouched = (abs_rem.tv_sec == 123 && abs_rem.tv_nsec == 456) ? 1 : 0;

  /* sleep(2) interrupted after 25ms returns whole seconds rem.tv_sec == 1 (never 2). */
  alrm_count = 0;
  if (setitimer(ITIMER_REAL, &arm_sleep, NULL) != 0) _exit(53);
  unsigned int sleep_rem = sleep(2);

  int usleep_rc = usleep(5000);
  printf(
      "sleep: ns_eintr=%d rem_pre=%d abs_eintr=%d abs_rem_kept=%d sleep_rem=%u usleep_ok=%d\n",
      (ns_rc == -1 && ns_err == EINTR) ? 1 : 0,
      rem_pre_dispatch,
      abs_rc == EINTR ? 1 : 0,
      abs_rem_untouched,
      sleep_rem,
      usleep_rc == 0 ? 1 : 0);
  fflush(stdout);

  /* 5. execv: ITIMER_REAL survives and fires its original alarm; POSIX timer deleted */
  timer_t t_exec;
  struct sigevent sev_exec;
  memset(&sev_exec, 0, sizeof(sev_exec));
  sev_exec.sigev_notify = SIGEV_SIGNAL;
  sev_exec.sigev_signo = SIGUSR2;
  if (timer_create(CLOCK_MONOTONIC, &sev_exec, &t_exec) != 0) _exit(60);
  struct itimerspec spec_exec = {{0, 0}, {5, 0}};
  if (timer_settime(t_exec, 0, &spec_exec, NULL) != 0) _exit(61);

  block_signal(SIGALRM, &oldmask);
  struct itimerval surv = {{0, 0}, {0, 200000}};
  if (setitimer(ITIMER_REAL, &surv, NULL) != 0) _exit(62);

  char tid_buf[32];
  snprintf(tid_buf, sizeof(tid_buf), "%ld", (long)(intptr_t)t_exec);
  char *next_argv[4];
  next_argv[0] = argv[0];
  next_argv[1] = "--after-exec";
  next_argv[2] = tid_buf;
  next_argv[3] = NULL;
  execv(argv[0], next_argv);
  _exit(63);
}
