export {
  CanonicalOfd,
  FD_FLAG_CLOEXEC,
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SOCK,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  MAX_OPEN_FDS_PER_PROCESS,
  PIPE_BUF,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  STATUS_FLAG_SYNC,
  createKernelPipe,
  type ProcessFdEntry,
} from "./ofd.js";
export { KernelProcessTable } from "./process-table.js";
export { KernelPtyEndpoint, TermiosLFlag, type TermiosState } from "./pty.js";
export { PollEvent, pollDescriptors, type PollTarget } from "./readiness.js";
export { KernelMemfd, MappingFlags, MappingProt, MemfdSeal, mapProcessDescriptor } from "./shm.js";
export { SCM_MAX_FD, SocketShutdownHow, UnixSocketEndpoint } from "./unix-socket.js";
