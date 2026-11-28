/* Minimal WASI-only non-tty POSIX <termios.h> shim for upstream ncurses 6.6.
 * WASI Preview 1 has no POSIX termios ioctls; every descriptor reports ENOTTY
 * and B0 output speed, matching non-tty pipes on Unix.
 */
#ifndef WAFFLE_WASI_COMPAT_TERMIOS_H
#define WAFFLE_WASI_COMPAT_TERMIOS_H

#include <errno.h>

typedef unsigned int tcflag_t;
typedef unsigned char cc_t;
typedef unsigned int speed_t;

#define NCCS 32

struct termios {
    tcflag_t c_iflag;
    tcflag_t c_oflag;
    tcflag_t c_cflag;
    tcflag_t c_lflag;
    cc_t c_cc[NCCS];
    speed_t c_ispeed;
    speed_t c_ospeed;
};

/* c_iflag bits */
#define IGNBRK  0000001u
#define BRKINT  0000002u
#define IGNPAR  0000004u
#define PARMRK  0000010u
#define INPCK   0000020u
#define ISTRIP  0000040u
#define INLCR   0000100u
#define IGNCR   0000200u
#define ICRNL   0000400u
#define IXON    0002000u
#define IXANY   0004000u
#define IXOFF   0010000u

/* c_oflag bits */
#define OPOST   0000001u
#define ONLCR   0000004u
#define OCRNL   0000010u
#define ONOCR   0000020u
#define ONLRET  0000040u
#define OFILL   0000100u
#define OFDEL   0000200u
#define TABDLY  0014000u
#define TAB0    0000000u
#define TAB3    0014000u

/* c_cflag bits */
#define CSIZE   0000060u
#define CS5     0000000u
#define CS6     0000020u
#define CS7     0000040u
#define CS8     0000060u
#define CSTOPB  0000100u
#define CREAD   0000200u
#define PARENB  0000400u
#define PARODD  0001000u
#define HUPCL   0002000u
#define CLOCAL  0004000u

/* c_lflag bits */
#define ISIG    0000001u
#define ICANON  0000002u
#define ECHO    0000010u
#define ECHOE   0000020u
#define ECHOK   0000040u
#define ECHONL  0000100u
#define NOFLSH  0000200u
#define TOSTOP  0000400u
#define IEXTEN  0100000u

/* c_cc indices */
#define VINTR   0
#define VQUIT   1
#define VERASE  2
#define VKILL   3
#define VEOF    4
#define VTIME   5
#define VMIN    6
#define VSTART  8
#define VSTOP   9
#define VSUSP   10
#define VEOL    11

/* Baud rates */
#define B0      0000000u
#define B50     0000001u
#define B75     0000002u
#define B110    0000003u
#define B134    0000004u
#define B150    0000005u
#define B200    0000006u
#define B300    0000007u
#define B600    0000010u
#define B1200   0000011u
#define B1800   0000012u
#define B2400   0000013u
#define B4800   0000014u
#define B9600   0000015u
#define B19200  0000016u
#define B38400  0000017u

/* tcsetattr actions */
#define TCSANOW   0
#define TCSADRAIN 1
#define TCSAFLUSH 2

/* tcflush queue selectors */
#define TCIFLUSH  0
#define TCOFLUSH  1
#define TCIOFLUSH 2

/* tcflow actions */
#define TCOOFF 0
#define TCOON  1
#define TCIOFF 2
#define TCION  3

static inline int tcgetattr(int fd, struct termios *termios_p) {
    (void)fd;
    (void)termios_p;
    errno = ENOTTY;
    return -1;
}

static inline int tcsetattr(int fd, int optional_actions, const struct termios *termios_p) {
    (void)fd;
    (void)optional_actions;
    (void)termios_p;
    errno = ENOTTY;
    return -1;
}

static inline speed_t cfgetospeed(const struct termios *termios_p) {
    (void)termios_p;
    return B0;
}

static inline speed_t cfgetispeed(const struct termios *termios_p) {
    (void)termios_p;
    return B0;
}

static inline int cfsetospeed(struct termios *termios_p, speed_t speed) {
    if (termios_p != 0) termios_p->c_ospeed = speed;
    return 0;
}

static inline int cfsetispeed(struct termios *termios_p, speed_t speed) {
    if (termios_p != 0) termios_p->c_ispeed = speed;
    return 0;
}

static inline int tcdrain(int fd) {
    (void)fd;
    errno = ENOTTY;
    return -1;
}

static inline int tcflush(int fd, int queue_selector) {
    (void)fd;
    (void)queue_selector;
    errno = ENOTTY;
    return -1;
}

static inline int tcflow(int fd, int action) {
    (void)fd;
    (void)action;
    errno = ENOTTY;
    return -1;
}

static inline int tcsendbreak(int fd, int duration) {
    (void)fd;
    (void)duration;
    errno = ENOTTY;
    return -1;
}

#endif /* WAFFLE_WASI_COMPAT_TERMIOS_H */
