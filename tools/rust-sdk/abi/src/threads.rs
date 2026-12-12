use core::mem::MaybeUninit;
use core::ptr;
use libc::*;

unsafe extern "C" {
    fn check_attributes(attr: *const pthread_attr_t, expected: size_t) -> bool;
}

pub extern "C" fn entry(arg: *mut c_void) -> *mut c_void {
    arg
}

pub fn creation(entry: extern "C" fn(*mut c_void) -> *mut c_void) {
    const STACK: size_t = 1024 * 1024;
    unsafe {
        let mut attr = MaybeUninit::uninit();
        let attr = attr.as_mut_ptr();
        assert_eq!(pthread_attr_init(attr), 0);
        assert_eq!(pthread_attr_setstacksize(attr, STACK), 0);
        assert!(check_attributes(attr, STACK));
        let mut thread = MaybeUninit::uninit();
        let mut value = 0u8;
        let argument = (&raw mut value).cast();
        *__errno_location() = EBUSY;
        let result = pthread_create(thread.as_mut_ptr(), attr, entry, argument);
        assert_eq!(pthread_attr_destroy(attr), 0);
        if cfg!(target_feature = "atomics") {
            assert_eq!(result, 0);
            let mut returned = ptr::null_mut();
            assert_eq!(pthread_join(thread.assume_init(), &mut returned), 0);
            assert_eq!(returned, argument);
            return;
        }
        assert_eq!(result, ENOTSUP);
        assert_eq!(*__errno_location(), EBUSY);
    }
}
