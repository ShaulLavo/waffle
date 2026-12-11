/**
 * Descriptor flags, as `F_GETFD` returns and `F_SETFD` takes them: per descriptor, not per open
 * file description, and a separate bit space from WASI's fdflags. A leaf module, so guest code
 * reads them without loading the kernel's descriptor tables.
 */
export const FD_FLAG_CLOEXEC = 1
