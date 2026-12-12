use libc::*;

unsafe extern "C" {
    fn check_status(
        s: c_int,
        exited: bool,
        signaled: bool,
        stopped: bool,
        continued: bool,
        code: c_int,
        term: c_int,
        stop: c_int,
        core: bool,
    ) -> bool;
    fn file_type(mode: mode_t) -> mode_t;
    fn check_set(set: *mut fd_set, low: c_int, high: c_int) -> bool;
}

pub fn compare() {
    for s in 0..=u16::MAX as i32 {
        assert!(unsafe {
            check_status(
                s,
                WIFEXITED(s),
                WIFSIGNALED(s),
                WIFSTOPPED(s),
                WIFCONTINUED(s),
                WEXITSTATUS(s),
                WTERMSIG(s),
                WSTOPSIG(s),
                WCOREDUMP(s),
            )
        });
    }
    for kind in [
        S_IFREG, S_IFDIR, S_IFCHR, S_IFBLK, S_IFIFO, S_IFLNK, S_IFSOCK,
    ] {
        let mode = kind | S_IRWXU;
        assert_eq!(unsafe { file_type(mode) }, mode & S_IFMT);
    }
    let low = STDOUT_FILENO;
    let high = (FD_SETSIZE - 1) as c_int;
    unsafe {
        let mut set = core::mem::zeroed();
        FD_ZERO(&mut set);
        FD_SET(low, &mut set);
        FD_SET(high, &mut set);
        FD_SET(low, &mut set);
        FD_CLR(low, &mut set);
        assert!(check_set(&mut set, low, high));
        assert!(FD_ISSET(low, &set) && !FD_ISSET(high, &set));
    }
}
