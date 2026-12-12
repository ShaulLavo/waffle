use core::ptr;
use core::sync::atomic::{AtomicI32, Ordering};
use libc::*;

unsafe extern "C" {
    fn check_disposition(handler: sighandler_t) -> c_int;
    fn check_action(sig: c_int, expected: sighandler_t) -> bool;
    fn check_invalid() -> bool;
    fn check_info(sig: c_int, handler: InfoHandler) -> bool;
    fn ignore(sig: c_int) -> sighandler_t;
}

static OBSERVED: AtomicI32 = AtomicI32::new(0);

pub extern "C" fn handler(sig: c_int) {
    OBSERVED.store(sig, Ordering::Relaxed);
}

pub unsafe extern "C" fn with_info(sig: c_int, info: *mut siginfo_t, context: *mut c_void) {
    if !info.is_null() && unsafe { (*info).si_signo } == sig && context.is_null() {
        OBSERVED.store(sig, Ordering::Relaxed);
    }
    unsafe { *__errno_location() = EIO }
}

fn disposition(handler: sighandler_t) -> c_int {
    match handler {
        SIG_DFL => 0,
        SIG_IGN => 1,
        SIG_ERR => -1,
        _ => 2,
    }
}

pub type InfoHandler = unsafe extern "C" fn(c_int, *mut siginfo_t, *mut c_void);

pub fn round_trip(first: sighandler_t, info: InfoHandler) {
    for value in [SIG_DFL, SIG_IGN, SIG_ERR, first] {
        assert_eq!(disposition(value), unsafe { check_disposition(value) });
    }
    unsafe {
        let old = signal(SIGUSR1, first);
        assert_ne!(old, SIG_ERR);
        assert!(check_action(SIGUSR1, first));
        assert_eq!(raise(SIGUSR1), 0);
        assert_eq!(OBSERVED.load(Ordering::Relaxed), SIGUSR1);
        assert_eq!(ignore(SIGUSR1), first);
        assert!(check_action(SIGUSR1, SIG_IGN));
        assert_eq!(signal(SIGUSR1, old), SIG_IGN);
        assert!(check_action(SIGUSR1, old));
        *__errno_location() = EBUSY;
        assert_eq!(signal(0, SIG_DFL), SIG_ERR);
        assert_eq!(*__errno_location(), EINVAL);
        assert!(check_invalid());
    }
    info_action(info);
}

fn info_action(with_info: InfoHandler) {
    unsafe {
        let mut action: sigaction = core::mem::zeroed();
        let mut old = core::mem::zeroed();
        action.sa_sigaction = with_info as *const () as sighandler_t;
        action.sa_flags = SA_SIGINFO | SA_RESTART;
        assert_eq!(sigemptyset(&mut action.sa_mask), 0);
        assert_eq!(sigaddset(&mut action.sa_mask, SIGUSR1), 0);
        assert_eq!(sigaction(SIGUSR2, &action, &mut old), 0);
        assert!(check_info(SIGUSR2, with_info));
        assert_eq!(OBSERVED.load(Ordering::Relaxed), SIGUSR2);
        assert_eq!(sigaction(SIGUSR2, &old, ptr::null_mut()), 0);
    }
}
