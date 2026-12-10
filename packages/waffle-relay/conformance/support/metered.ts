// A loopback target that reads only the bytes a row releases. Its receive buffer is pinned with
// SO_RCVBUF, which turns off Linux receive-buffer autotuning, so a release opens room for about
// the bytes it reads. A paused target can still take bytes into a window it advertised earlier;
// `openWindow` reports what is left of it. Node and Bun sockets can neither pin the buffer nor
// stop reading exactly, so this target calls libc through bun:ffi. Linux 6.2 or later, the first
// release whose TCP_INFO carries `tcpi_rcv_wnd`; creating a target on anything else fails.
import { dlopen, FFIType, ptr, read, type Pointer } from "bun:ffi";
import { createHash } from "node:crypto";
import { refuseLate, Tracked, type Owner } from "./ownership.ts";

const AF_INET = 2;
const SOCK_STREAM = 1;
const SOCK_NONBLOCK = 0o4000;
const SOCK_CLOEXEC = 0o2000000;
const SOL_SOCKET = 1;
const SO_RCVBUF = 8;
const MSG_DONTWAIT = 0x40;
const SHUT_WR = 1;
const EAGAIN = 11;
const IPPROTO_TCP = 6;
const TCP_INFO = 11;
const TCP_QUICKACK = 12;
/** `struct tcp_info` from linux/tcp.h: its size, and the offset and size of `tcpi_rcv_wnd`. */
const TCP_INFO_BYTES = 280;
const TCPI_RCV_WND = 232;
const TCPI_RCV_WND_BYTES = 4;
const TCPI_RCV_WND_KERNEL = "Linux 6.2";

type Libc = ReturnType<typeof load>;
let loaded: Libc | undefined;

function load() {
  return dlopen("libc.so.6", {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    setsockopt: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    getsockopt: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    getsockname: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    accept4: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    recv: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
    shutdown: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
}

function libc(): Libc {
  if (process.platform !== "linux") {
    throw new Error(`the metered target needs ${TCPI_RCV_WND_KERNEL} or later`);
  }
  loaded ??= load();
  return loaded;
}

export interface MeteredTarget {
  readonly destination: (
    host: string,
    port?: number,
  ) => {
    host: string;
    port: number;
    connect: { host: string; port: number };
  };
  /**
   * Bytes the relay may still send before the target reads again: what is left of the receive
   * window the target last advertised. It asks for any delayed ACK to go out now; when the ACK is
   * still pending, the value is the larger window of the previous ACK. 0 means nothing can reach
   * the paused target: Linux announces a window only from free buffer space, which only a read
   * creates, and its zero-window probes carry no new data.
   */
  openWindow(): number;
  /** Reads exactly `bytes` more, then reads nothing until the next call. */
  release(bytes: number, ms?: number): Promise<void>;
  /** Reads freely from now on, and ends its side at the relay's FIN. */
  resume(): void;
  /** What arrived by the relay's FIN. Call after `resume`. */
  received(ms?: number): Promise<{ bytes: number; digest: string }>;
  close(): Promise<void>;
}

const metered = new Tracked<MeteredTarget>("target");

/** Closes the metered targets `owner` created (all without an owner). Returns how many. */
export async function closeMetered(owner?: Owner): Promise<number> {
  const open = metered.take(owner);
  await Promise.all(open.map((entry) => entry.close()));
  return open.length;
}

/** A target with a `receiveBuffer`-byte SO_RCVBUF that accepts one connection. */
export async function meteredTarget(receiveBuffer = 65536): Promise<MeteredTarget> {
  refuseLate("target");
  const { symbols: c } = libc();
  const check = (result: number, what: string) => {
    if (result < 0) throw new Error(`metered target: ${what} failed, errno ${errno()}`);
    return result;
  };
  const errno = () => read.i32(c.__errno_location() as Pointer);
  const listener = check(
    c.socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0),
    "socket",
  );
  let connection = -1;
  let closed = false;
  let port: number;
  try {
    port = listen(c, listener, receiveBuffer, check);
    tcpInfo(c, listener, check);
  } catch (error) {
    c.close(listener);
    throw error;
  }

  const hash = createHash("sha256");
  const buffer = new Uint8Array(65536);
  let bytes = 0;
  let digest: string | undefined;
  let free = false;

  const accepted = async (end: number) => {
    while (connection < 0) {
      connection = c.accept4(listener, null, null, SOCK_NONBLOCK | SOCK_CLOEXEC);
      if (connection >= 0) return;
      if (errno() !== EAGAIN) check(-1, "accept");
      if (performance.now() > end) throw new Error("metered target: no connection");
      await Bun.sleep(1);
    }
  };
  /** Reads what is ready, at most `limit` bytes. Returns the count, 0 when nothing is ready. */
  const readReady = (limit: number) => {
    const count = Number(
      c.recv(connection, ptr(buffer), Math.min(limit, buffer.length), MSG_DONTWAIT),
    );
    if (count > 0) {
      hash.update(buffer.subarray(0, count));
      bytes += count;
      return count;
    }
    if (count === 0) {
      digest ??= hash.digest("hex");
      return 0;
    }
    if (errno() !== EAGAIN) check(-1, "recv");
    return 0;
  };
  const drain = async () => {
    while (!closed && digest === undefined) {
      if (readReady(buffer.length) === 0) await Bun.sleep(1);
    }
    if (!closed) c.shutdown(connection, SHUT_WR);
  };

  const target: MeteredTarget = {
    destination: (host, destinationPort = 9000) => ({
      host,
      port: destinationPort,
      connect: { host: "127.0.0.1", port },
    }),
    openWindow() {
      if (connection < 0) throw new Error("metered target: no connection");
      return advertisedWindow(c, connection, check);
    },
    async release(count, ms = 10_000) {
      const end = performance.now() + ms;
      await accepted(end);
      for (let left = count; left > 0;) {
        const got = readReady(left);
        left -= got;
        if (got > 0) continue;
        if (digest !== undefined) throw new Error("metered target: FIN before the release");
        if (performance.now() > end) throw new Error(`metered target: ${left} bytes not read`);
        await Bun.sleep(1);
      }
    },
    resume() {
      if (free) return;
      free = true;
      void accepted(performance.now() + 10_000)
        .then(drain)
        .catch(() => {});
    },
    async received(ms = 10_000) {
      const end = performance.now() + ms;
      while (digest === undefined) {
        if (performance.now() > end) throw new Error("metered target: no FIN");
        await Bun.sleep(2);
      }
      return { bytes, digest };
    },
    async close() {
      if (closed) return;
      closed = true;
      metered.delete(target);
      if (connection >= 0) c.close(connection);
      c.close(listener);
    },
  };
  metered.add(target);
  return target;
}

/** Pins the listener's receive buffer, binds it to a loopback port and listens. Returns the port. */
function listen(
  c: Libc["symbols"],
  listener: number,
  receiveBuffer: number,
  check: (result: number, what: string) => number,
): number {
  // Accepted sockets inherit the listener's pinned buffer.
  check(
    c.setsockopt(listener, SOL_SOCKET, SO_RCVBUF, ptr(new Int32Array([receiveBuffer])), 4),
    "setsockopt",
  );
  const address = new Uint8Array(16);
  address[0] = AF_INET;
  address.set([127, 0, 0, 1], 4);
  check(c.bind(listener, ptr(address), address.length), "bind");
  check(c.listen(listener, 1), "listen");
  check(c.getsockname(listener, ptr(address), ptr(new Uint32Array([16]))), "getsockname");
  return (address[2]! << 8) | address[3]!;
}

/** What is left of the receive window `socket` last advertised, after flushing a delayed ACK. */
function advertisedWindow(
  c: Libc["symbols"],
  socket: number,
  check: (result: number, what: string) => number,
): number {
  check(
    c.setsockopt(socket, IPPROTO_TCP, TCP_QUICKACK, ptr(new Int32Array([1])), 4),
    "setsockopt",
  );
  return tcpInfo(c, socket, check).getUint32(TCPI_RCV_WND, true);
}

/** Reads `socket`'s TCP_INFO. Fails when the kernel's struct ends before `tcpi_rcv_wnd`. */
function tcpInfo(
  c: Libc["symbols"],
  socket: number,
  check: (result: number, what: string) => number,
): DataView {
  const info = new Uint8Array(TCP_INFO_BYTES);
  const length = new Uint32Array([TCP_INFO_BYTES]);
  check(c.getsockopt(socket, IPPROTO_TCP, TCP_INFO, ptr(info), ptr(length)), "getsockopt");
  if (length[0]! < TCPI_RCV_WND + TCPI_RCV_WND_BYTES) {
    throw new Error(
      `the metered target needs ${TCPI_RCV_WND_KERNEL} or later: this kernel's TCP_INFO ` +
        `(${length[0]} bytes) has no tcpi_rcv_wnd`,
    );
  }
  return new DataView(info.buffer);
}
