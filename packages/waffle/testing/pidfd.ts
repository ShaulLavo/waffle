import { dlopen, FFIType, read } from "bun:ffi";

const ESRCH = 3;
// The generic syscall table numbers these on every Linux architecture. Calling them through
// `syscall` instead of glibc's wrappers keeps glibc older than 2.36 working.
const SYS_PIDFD_SEND_SIGNAL = 424;
const SYS_PIDFD_OPEN = 434;

function openLibc() {
  return dlopen("libc.so.6", {
    syscall: {
      args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64],
      returns: FFIType.i64_fast,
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
    const fd = Number(symbols().syscall(SYS_PIDFD_OPEN, pid, 0, 0, 0));
    return fd < 0 ? undefined : new ProcessHandle(pid, fd);
  }
  /** Sends `signal` and returns 0, ESRCH once the process has been reaped, or another errno. */
  signal(signal: number): number {
    if (this.fd < 0) return ESRCH;
    if (Number(symbols().syscall(SYS_PIDFD_SEND_SIGNAL, this.fd, signal, 0, 0)) === 0) return 0;
    return errno();
  }
  /** True until the process has been reaped; a zombie still counts. */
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
