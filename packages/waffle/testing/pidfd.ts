import { dlopen, FFIType, ptr, read } from "bun:ffi";

const ESRCH = 3;
// The generic syscall table numbers these on every Linux architecture. Calling them through
// `syscall` instead of glibc's wrappers keeps glibc older than 2.36 working.
const SYS_PIDFD_SEND_SIGNAL = 424;
const SYS_PIDFD_OPEN = 434;
const POLLIN = 1;

function openLibc() {
  return dlopen("libc.so.6", {
    syscall: {
      args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64],
      returns: FFIType.i64_fast,
    },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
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
  /** Opens `pid`, or returns undefined when it no longer exists. Other failures throw. */
  static open(pid: number): ProcessHandle | undefined {
    const fd = Number(symbols().syscall(SYS_PIDFD_OPEN, pid, 0, 0, 0));
    if (fd >= 0) return new ProcessHandle(pid, fd);
    const error = errno();
    if (error === ESRCH) return undefined;
    throw new Error(`pidfd_open(${pid}) failed: errno ${error}`);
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
  /**
   * True once every thread of the process has exited. A pidfd polls readable only then, so a
   * process whose main thread exited while another thread runs has not exited, although its
   * stat state is `Z`.
   */
  exited(): boolean {
    if (this.fd < 0) return true;
    const entry = new Int32Array([this.fd, POLLIN]);
    const ready = symbols().poll(ptr(entry), 1, 0);
    if (ready < 0) throw new Error(`poll on the pidfd of ${this.pid} failed: errno ${errno()}`);
    // revents is the high half of the second word.
    return ready > 0 && entry[1]! >>> 16 !== 0;
  }
  close(): void {
    if (this.fd < 0) return;
    symbols().close(this.fd);
    this.fd = -1;
  }
}

export { ESRCH };
