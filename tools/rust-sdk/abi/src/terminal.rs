use core::ptr;
use libc::*;

fn attributes(fd: c_int) -> termios {
    unsafe {
        let mut value = core::mem::zeroed();
        assert_eq!(tcgetattr(fd, &mut value), 0);
        value
    }
}

pub fn round_trip() {
    let (mut master, mut slave) = (-1, -1);
    unsafe {
        assert_eq!(
            openpty(
                &mut master,
                &mut slave,
                ptr::null_mut(),
                ptr::null(),
                ptr::null()
            ),
            0
        );
        assert_eq!(isatty(slave), 1);
        let original = attributes(slave);
        assert_ne!(original.c_lflag & ICANON, 0);
        let mut raw = original;
        cfmakeraw(&mut raw);
        assert_eq!(cfsetspeed(&mut raw, B9600), 0);
        assert_eq!(tcsetattr(slave, TCSANOW, &raw), 0);
        let active = attributes(master);
        assert_eq!(active.c_lflag & (ICANON | ECHO), 0);
        assert_eq!(active.c_cc[VMIN], 1);
        assert_eq!(active.c_cc[VTIME], 0);
        assert_eq!(cfgetospeed(&active), B9600);
        raw_input(master, slave);
        assert_eq!(tcsetattr(slave, TCSANOW, &original), 0);
        assert_eq!(attributes(master).c_lflag, original.c_lflag);
        assert_eq!(close(slave), 0);
        assert_eq!(close(master), 0);
    }
}

fn raw_input(master: c_int, slave: c_int) {
    // A canonical terminal would translate CR to LF. Raw input preserves the byte.
    const INPUT: u8 = b'\r';
    let mut byte = 0u8;
    unsafe {
        assert_eq!(write(master, ptr::from_ref(&INPUT).cast(), 1), 1);
        assert_eq!(read(slave, (&raw mut byte).cast(), 1), 1);
    }
    assert_eq!(byte, INPUT);
}
