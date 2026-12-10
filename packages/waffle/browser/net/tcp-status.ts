// Existing guest transport status values. No namespace or loader dependencies.
export const TCP_IN_USE = -10;
export const TCP_REFUSED = -11;
export const TCP_PIPE = -12;
export const TCP_INVALID = -13;
/** Sticky outbound failure, including before its queued Error record reaches the guest. */
export const TCP_RESET = -14;

/** Negative error codes of the network module wire ABI (`network/src/abi.rs`), before mapping to guest statuses. */
export const NetModuleError = {
  WouldBlock: -1,
  InvalidInput: -2,
  AddrInUse: -3,
  AddrNotAvailable: -4,
  ConnectionRefused: -5,
  BrokenPipe: -6,
  Unsupported: -10,
  QuotaExceeded: -17,
} as const;
