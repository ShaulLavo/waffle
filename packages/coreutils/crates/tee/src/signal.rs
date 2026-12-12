pub(crate) const SIGPIPE: i32 = 13;
pub(crate) const SIG_IGN: usize = usize::MAX - 1;
pub(crate) const SIG_ERR: usize = usize::MAX;

unsafe extern "C" {
    pub(crate) fn signal(sig: i32, handler: usize) -> usize;
}
