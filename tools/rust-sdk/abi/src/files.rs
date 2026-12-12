use core::ffi::CStr;
use core::ptr;
use libc::*;

unsafe extern "C" {
    fn check_file(fd: c_int, metadata: *const stat, position: off_t, modified: time_t) -> bool;
    fn check_fd(fd: c_int, flags: c_int) -> bool;
}

const NAME: &CStr = c"waffle-abi-raw-\xff";
const OTHER_FILE: &CStr = c"waffle-abi";
const MODE: mode_t = S_IRUSR | S_IWUSR;
const POSITION: off_t = (1 << 33) + 123;
const AFTER_2038: time_t = 2_200_000_000;

pub fn round_trip() {
    unsafe {
        let dir = open(c".".as_ptr(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        assert!(dir >= 0 && check_fd(dir, FD_CLOEXEC));
        let flags = O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC;
        let fd = openat(dir, NAME.as_ptr(), flags, MODE);
        assert!(fd >= 0 && check_fd(fd, FD_CLOEXEC));
        let ino = metadata(fd);
        descriptors(fd);
        assert_eq!(close(fd), 0);
        let entries = fdopendir(dir);
        assert!(!entries.is_null());
        assert!(find(entries, ino));
        assert_eq!(closedir(entries), 0);
        assert_eq!(unlink(NAME.as_ptr()), 0);
        *__errno_location() = EBUSY;
        assert_eq!(open(NAME.as_ptr(), O_RDONLY), -1);
        assert_eq!(*__errno_location(), ENOENT);
        let created = open(OTHER_FILE.as_ptr(), flags, MODE);
        assert!(created >= 0 && check_fd(created, FD_CLOEXEC));
        assert_eq!(close(created), 0);
        assert_eq!(unlink(OTHER_FILE.as_ptr()), 0);
    }
}

fn metadata(fd: c_int) -> ino_t {
    let time = timespec {
        tv_sec: AFTER_2038,
        tv_nsec: 123456789,
    };
    let times = [
        timespec {
            tv_sec: 0,
            tv_nsec: UTIME_OMIT,
        },
        time,
    ];
    unsafe {
        assert_eq!(lseek(fd, POSITION, SEEK_SET), POSITION);
        assert_eq!(futimens(fd, times.as_ptr()), 0);
        let mut metadata: stat = core::mem::zeroed();
        assert_eq!(fstat(fd, &mut metadata), 0);
        assert_eq!(metadata.st_mtim.tv_sec, time.tv_sec);
        assert_eq!(metadata.st_mtim.tv_nsec, time.tv_nsec);
        assert_eq!(metadata.st_mode, S_IFREG | MODE);
        assert_eq!(metadata.st_size, 0);
        assert!(check_file(fd, &metadata, POSITION, AFTER_2038));
        metadata.st_ino
    }
}

fn find(dir: *mut DIR, ino: ino_t) -> bool {
    loop {
        let entry = unsafe { readdir(dir) };
        if entry.is_null() {
            return false;
        }
        // The C flexible member extends past Rust's zero-length d_name.
        let field: *const [c_char; 0] = unsafe { ptr::addr_of!((*entry).d_name) };
        let name = unsafe { CStr::from_ptr(field.cast()) };
        if name == NAME {
            return unsafe { (*entry).d_ino == ino && (*entry).d_type == DT_REG };
        }
    }
}

fn descriptors(fd: c_int) {
    const MINIMUM: c_int = 23;
    unsafe {
        let other = fcntl(fd, F_DUPFD_CLOEXEC, MINIMUM);
        assert!(other >= MINIMUM && check_fd(other, FD_CLOEXEC));
        assert_eq!(fcntl(other, F_SETFD, 0), 0);
        assert!(check_fd(other, 0) && check_fd(fd, FD_CLOEXEC));
        assert_eq!(flock(fd, LOCK_EX | LOCK_NB), 0);
        assert_eq!(flock(other, LOCK_UN), 0);
        assert_eq!(close(other), 0);
        let mut ends = [-1; 2];
        assert_eq!(pipe2(ends.as_mut_ptr(), O_CLOEXEC), 0);
        let [reader, writer] = ends;
        assert!(check_fd(reader, FD_CLOEXEC) && check_fd(writer, FD_CLOEXEC));
        let enabled: c_int = 1;
        assert_eq!(ioctl(reader, FIONBIO, &raw const enabled), 0);
        let mut byte = 0u8;
        assert_eq!(read(reader, (&raw mut byte).cast(), 1), -1);
        assert_eq!(*__errno_location(), EAGAIN);
        assert_eq!(close(writer), 0);
        assert_eq!(read(reader, (&raw mut byte).cast(), 1), 0);
        assert_eq!(close(reader), 0);
    }
}
