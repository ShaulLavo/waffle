use libc::*;

unsafe extern "C" {
    fn check_timeout(fd: c_int, sec: time_t, usec: suseconds_t) -> bool;
    fn consume(fd: c_int, bytes: *const u8, len: size_t) -> bool;
}

pub fn round_trip() {
    let mut pair = [-1; 2];
    unsafe {
        assert_eq!(
            socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair.as_mut_ptr()),
            0
        );
        let [reader, writer] = pair;
        assert_eq!(fcntl(reader, F_GETFD), FD_CLOEXEC);
        timeout(reader);
        const DATA: &[u8; 6] = b"waffle";
        let mut bytes = *DATA;
        let mut received = [0u8; DATA.len()];
        let mut vectors = scatter(&mut bytes, 2);
        let mut msg: msghdr = core::mem::zeroed();
        msg.msg_iov = vectors.as_mut_ptr();
        msg.msg_iovlen = vectors.len() as c_int;
        assert_eq!(sendmsg(writer, &msg, MSG_NOSIGNAL), bytes.len() as ssize_t);
        let mut pieces = scatter(&mut received, 4);
        msg.msg_iov = pieces.as_mut_ptr();
        assert_eq!(recvmsg(reader, &mut msg, MSG_PEEK), bytes.len() as ssize_t);
        assert_eq!(received, bytes);
        assert!(consume(reader, bytes.as_ptr(), bytes.len()));
        assert_eq!(close(writer), 0);
        assert_eq!(close(reader), 0);
    }
}

fn scatter(bytes: &mut [u8], split: usize) -> [iovec; 2] {
    let (a, b) = bytes.split_at_mut(split);
    [a, b].map(|s| iovec {
        iov_base: s.as_mut_ptr().cast(),
        iov_len: s.len(),
    })
}

fn timeout(fd: c_int) {
    let interval = timeval {
        tv_sec: 3,
        tv_usec: 1000,
    };
    let len = size_of::<timeval>() as socklen_t;
    unsafe {
        assert_eq!(
            setsockopt(
                fd,
                SOL_SOCKET,
                SO_RCVTIMEO,
                (&raw const interval).cast(),
                len
            ),
            0
        );
        assert!(check_timeout(fd, interval.tv_sec, interval.tv_usec));
    }
}
