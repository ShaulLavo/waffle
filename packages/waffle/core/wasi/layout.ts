/**
 * Sizes and field offsets of the records a guest reads and writes in its linear memory. Preview 1
 * fixes its layouts in wasi-libc's `__wasi_*_t` types. `filestat` lives in filestat.ts.
 * They are `enum`s so bundlers inline the members into reads and writes.
 */

/** `__wasi_size_t`: the u32 a length or count is returned in. */
export enum WasiSize {
  Bytes = 4,
}
/** A wasm32 guest pointer, as in the `argv` and `environ` arrays. */
export enum GuestPointer {
  Bytes = 4,
}

/** `__wasi_iovec_t` and `__wasi_ciovec_t`: `buf` at 0, then `buf_len`. */
export enum Iovec {
  BufLen = 4,
  Bytes = 8,
}

/** `__wasi_fdstat_t`: filetype, flags, then the base and inheriting rights. */
export enum Fdstat {
  Filetype = 0,
  Flags = 2,
  RightsBase = 8,
  RightsInheriting = 16,
  Bytes = 24,
}

/** `__wasi_prestat_t`: tag at 0, then the directory name's length. */
export enum Prestat {
  DirNameLen = 4,
  Bytes = 8,
}

/** `__wasi_subscription_t`: `userdata` at 0, the tag, then a union of clock and fd requests. */
export enum SubscriptionRecord {
  Type = 8,
  Bytes = 48,
}
/** The clock arm of a `__wasi_subscription_t`, as offsets in the whole record. */
export enum SubscriptionClock {
  Id = 16,
  Timeout = 24,
  Flags = 40,
}
/** The fd arm of a `__wasi_subscription_t`, as offsets in the whole record. */
export enum SubscriptionFdReadwrite {
  Fd = 16,
}

/** `__wasi_event_t`: `userdata` at 0, errno, type, then the fd readiness fields. */
export enum EventRecord {
  Error = 8,
  Type = 10,
  Nbytes = 16,
  Flags = 24,
  Bytes = 32,
}

/** `runtime_fs.path_permissions_get` result: four u32s, `mode` at 0 (docs/host-abi.md). */
export enum PathPermissionsRecord {
  ModeSupported = 4,
  Access = 8,
  AccessSupported = 12,
  Bytes = 16,
}

/** `runtime_fs.path_open_cooperative` result: a u32 tag at 0, then an fd or alias (docs/host-abi.md). */
export enum CooperativeOpenRecord {
  Value = 4,
  Bytes = 8,
}
