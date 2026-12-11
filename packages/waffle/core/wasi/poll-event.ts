import { objectFreeze } from "../../proc/intrinsics/core.js"

/** Linux's poll(2) event bits, in Linux's values. */
export const PollEvent = objectFreeze({
  POLLIN: 0x0001,
  POLLPRI: 0x0002,
  POLLOUT: 0x0004,
  POLLERR: 0x0008,
  POLLHUP: 0x0010,
  POLLNVAL: 0x0020,
  POLLRDHUP: 0x2000,
} as const)
