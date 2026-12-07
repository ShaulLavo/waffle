// Rust ABI layout & live runtime round-trip check for struct termios (60 B) and struct winsize (8 B).
// Built by tooling/test-wasi-libc.ts against Waffle's patched wasi-libc sysroot and executed by
// tests/tty-libc.test.ts through the real runtime, broker and Workers.
use std::mem::{offset_of, size_of};

#[repr(C)]
#[derive(Clone, Copy)]
struct Termios {
    c_iflag: u32,
    c_oflag: u32,
    c_cflag: u32,
    c_lflag: u32,
    c_line: u8,
    c_cc: [u8; 32],
    __c_ispeed: u32,
    __c_ospeed: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Winsize {
    ws_row: u16,
    ws_col: u16,
    ws_xpixel: u16,
    ws_ypixel: u16,
}

const TCSANOW: i32 = 0;
const VMIN: usize = 6;
const VTIME: usize = 5;
const ICANON: u32 = 0o000002;
const ECHO: u32 = 0o000010;
const OPOST: u32 = 0o000001;
const B38400: u32 = 0o000017;
const B115200: u32 = 0o010002;

unsafe extern "C" {
    fn openpty(
        amaster: *mut i32,
        aslave: *mut i32,
        name: *mut u8,
        termp: *const Termios,
        winp: *const Winsize,
    ) -> i32;
    fn tcgetattr(fd: i32, termios_p: *mut Termios) -> i32;
    fn tcsetattr(fd: i32, optional_actions: i32, termios_p: *const Termios) -> i32;
    fn cfmakeraw(termios_p: *mut Termios);
    fn cfgetospeed(termios_p: *const Termios) -> u32;
    fn cfsetospeed(termios_p: *mut Termios, speed: u32) -> i32;
    fn tcgetwinsize(fd: i32, wsz: *mut Winsize) -> i32;
    fn tcsetwinsize(fd: i32, wsz: *const Winsize) -> i32;
    fn close(fd: i32) -> i32;
}

fn main() {
    assert_eq!(size_of::<Termios>(), 60);
    assert_eq!(offset_of!(Termios, c_iflag), 0);
    assert_eq!(offset_of!(Termios, c_oflag), 4);
    assert_eq!(offset_of!(Termios, c_cflag), 8);
    assert_eq!(offset_of!(Termios, c_lflag), 12);
    assert_eq!(offset_of!(Termios, c_line), 16);
    assert_eq!(offset_of!(Termios, c_cc), 17);
    assert_eq!(offset_of!(Termios, __c_ispeed), 52);
    assert_eq!(offset_of!(Termios, __c_ospeed), 56);

    assert_eq!(size_of::<Winsize>(), 8);
    assert_eq!(offset_of!(Winsize, ws_row), 0);
    assert_eq!(offset_of!(Winsize, ws_col), 2);
    assert_eq!(offset_of!(Winsize, ws_xpixel), 4);
    assert_eq!(offset_of!(Winsize, ws_ypixel), 6);

    let mut master: i32 = -1;
    let mut slave: i32 = -1;
    let init_ws = Winsize {
        ws_row: 30,
        ws_col: 100,
        ws_xpixel: 800,
        ws_ypixel: 600,
    };
    unsafe {
        assert_eq!(
            openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null(), &init_ws),
            0
        );
        assert!(master >= 0 && slave >= 0);

        let mut ws = Winsize {
            ws_row: 0,
            ws_col: 0,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        assert_eq!(tcgetwinsize(slave, &mut ws), 0);
        assert_eq!((ws.ws_row, ws.ws_col, ws.ws_xpixel, ws.ws_ypixel), (30, 100, 800, 600));

        let mut tio = std::mem::zeroed::<Termios>();
        assert_eq!(tcgetattr(slave, &mut tio), 0);
        assert_eq!(tio.c_lflag & (ICANON | ECHO), ICANON | ECHO);
        assert_eq!(cfgetospeed(&tio), B38400);

        cfmakeraw(&mut tio);
        assert_eq!(cfsetospeed(&mut tio, B115200), 0);
        tio.c_cc[VMIN] = 2;
        tio.c_cc[VTIME] = 5;
        assert_eq!(tcsetattr(slave, TCSANOW, &tio), 0);

        let mut back = std::mem::zeroed::<Termios>();
        assert_eq!(tcgetattr(slave, &mut back), 0);
        assert_eq!(back.c_lflag & (ICANON | ECHO), 0);
        assert_eq!(back.c_oflag & OPOST, 0);
        assert_eq!(cfgetospeed(&back), B115200);
        assert_eq!(back.c_cc[VMIN], 2);
        assert_eq!(back.c_cc[VTIME], 5);

        let next_ws = Winsize {
            ws_row: 42,
            ws_col: 132,
            ws_xpixel: 1056,
            ws_ypixel: 672,
        };
        assert_eq!(tcsetwinsize(slave, &next_ws), 0);
        let mut ws_back = std::mem::zeroed::<Winsize>();
        assert_eq!(tcgetwinsize(master, &mut ws_back), 0);
        assert_eq!(
            (ws_back.ws_row, ws_back.ws_col, ws_back.ws_xpixel, ws_back.ws_ypixel),
            (42, 132, 1056, 672)
        );

        assert_eq!(close(slave), 0);
        assert_eq!(close(master), 0);
    }
    println!("tty-rust-layout: ok");
}
