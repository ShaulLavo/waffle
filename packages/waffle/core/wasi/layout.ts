/**
 * Sizes and field offsets of the records a guest reads and writes in its linear memory. Preview 1
 * fixes its layouts in wasi-libc's `__wasi_*_t` types. `filestat` lives in filestat.ts.
 */

/** `__wasi_size_t`: the u32 a length or count is returned in. */
export const SIZE_BYTES = 4
/** A wasm32 guest pointer, as in the `argv` and `environ` arrays. */
export const POINTER_BYTES = 4

/** `__wasi_iovec_t` and `__wasi_ciovec_t`: `buf` at 0, then `buf_len`. */
export const IOVEC_BYTES = 8
export const IOVEC_BUF_LEN_OFFSET = 4

/** `__wasi_fdstat_t`: filetype, flags, then the base and inheriting rights. */
export const FDSTAT_BYTES = 24
export const FDSTAT_FILETYPE_OFFSET = 0
export const FDSTAT_FLAGS_OFFSET = 2
export const FDSTAT_RIGHTS_BASE_OFFSET = 8
export const FDSTAT_RIGHTS_INHERITING_OFFSET = 16

/** `__wasi_prestat_t`: tag at 0, then the directory name's length. */
export const PRESTAT_BYTES = 8
export const PRESTAT_DIR_NAME_LEN_OFFSET = 4

/** `__wasi_subscription_t`: `userdata` at 0, the tag, then a union of clock and fd requests. */
export const SUBSCRIPTION_BYTES = 48
export const SUBSCRIPTION_TYPE_OFFSET = 8
export const SUBSCRIPTION_CLOCK_ID_OFFSET = 16
export const SUBSCRIPTION_CLOCK_TIMEOUT_OFFSET = 24
export const SUBSCRIPTION_CLOCK_FLAGS_OFFSET = 40
export const SUBSCRIPTION_FD_OFFSET = 16

/** `__wasi_event_t`: `userdata` at 0, errno, type, then the fd readiness fields. */
export const EVENT_BYTES = 32
export const EVENT_ERROR_OFFSET = 8
export const EVENT_TYPE_OFFSET = 10
export const EVENT_NBYTES_OFFSET = 16
export const EVENT_FLAGS_OFFSET = 24

/** `runtime_fs.path_permissions_get` result: four u32s, `mode` at 0 (docs/host-abi.md). */
export const PERMISSIONS_BYTES = 16
export const PERMISSIONS_MODE_SUPPORTED_OFFSET = 4
export const PERMISSIONS_ACCESS_OFFSET = 8
export const PERMISSIONS_ACCESS_SUPPORTED_OFFSET = 12

/** `runtime_fs.path_open_cooperative` result: a u32 tag at 0, then an fd or alias (docs/host-abi.md). */
export const COOPERATIVE_OPEN_BYTES = 8
export const COOPERATIVE_OPEN_VALUE_OFFSET = 4
