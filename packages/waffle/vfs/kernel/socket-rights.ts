import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_ACCEPT,
  RIGHT_SOCK_SHUTDOWN,
} from "../../core/rights.js";
import {
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
} from "./slot-table.js";

const SOCKET_RIGHT_PAIRS: readonly (readonly [bigint, bigint])[] = [
  [FD_RIGHT_READ, RIGHT_FD_READ],
  [FD_RIGHT_WRITE, RIGHT_FD_WRITE],
  [FD_RIGHT_STAT, RIGHT_FD_FILESTAT_GET],
  [FD_RIGHT_SET_FLAGS, RIGHT_FD_FDSTAT_SET_FLAGS],
  [FD_RIGHT_POLL, RIGHT_POLL_FD_READWRITE],
  [FD_RIGHT_SOCK, RIGHT_SOCK_ACCEPT],
  [FD_RIGHT_SOCK_SHUTDOWN, RIGHT_SOCK_SHUTDOWN],
];

/** Map canonical socket kernel `FD_RIGHT_*` bits to their exact WASI rights mask. */
export function socketKernelRightsToWasiMask(rights: bigint): bigint {
  let mask = 0n;
  for (let i = 0; i < SOCKET_RIGHT_PAIRS.length; i++) {
    const [kernelRight, wasiRight] = SOCKET_RIGHT_PAIRS[i]!;
    if ((rights & kernelRight) !== 0n) mask |= wasiRight;
  }
  return mask;
}

/** Map WASI socket rights bits to their exact canonical kernel `FD_RIGHT_*` mask. */
export function socketWasiRightsToKernelMask(wasiBase: bigint): bigint {
  let mask = 0n;
  for (let i = 0; i < SOCKET_RIGHT_PAIRS.length; i++) {
    const [kernelRight, wasiRight] = SOCKET_RIGHT_PAIRS[i]!;
    if ((wasiBase & wasiRight) !== 0n) mask |= kernelRight;
  }
  return mask;
}
