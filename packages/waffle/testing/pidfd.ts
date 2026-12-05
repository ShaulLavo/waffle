import { dlopen, FFIType, read } from "bun:ffi";

const ESRCH = 3;

function openLibc() {
  return dlopen("libc.so.6", {
    pidfd_open: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
    pidfd_send_signal: {
      args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
}
let libc: ReturnType<typeof openLibc> | undefined;
function symbols(): ReturnType<typeof openLibc>["symbols"] {
  libc ??= openLibc();
  return libc.symbols;
}
function errno(): number {
  const location = symbols().__errno_location();
  return location === null ? 0 : read.i32(location, 0);
}

/**
 * One Linux process held through a pidfd. The descriptor names that process, never a later one
 * that reuses its PID, so a read followed by `alive()` proves the read was about it, and
 * `signal()` cannot reach an unrelated process.
 */
export class ProcessHandle {
  private constructor(
    readonly pid: number,
    private fd: number,
  ) {}
  /** Opens `pid`, or returns undefined when it no longer exists. */
  static open(pid: number): ProcessHandle | undefined {
    const fd = symbols().pidfd_open(pid, 0);
    return fd < 0 ? undefined : new ProcessHandle(pid, fd);
  }
  /** Sends `signal` and returns 0, ESRCH once the process has exited, or another errno. */
  signal(signal: number): number {
    if (this.fd < 0) return ESRCH;
    if (symbols().pidfd_send_signal(this.fd, signal, null, 0) === 0) return 0;
    return errno();
  }
  /** True while the process has not exited. */
  alive(): boolean {
    return this.signal(0) !== ESRCH;
  }
  close(): void {
    if (this.fd < 0) return;
    symbols().close(this.fd);
    this.fd = -1;
  }
}

export { ESRCH };
