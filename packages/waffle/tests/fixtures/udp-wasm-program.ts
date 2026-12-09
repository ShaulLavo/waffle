import { NET_MSG_TRUNC } from "../../browser/net/socket-lane-layout.js";
import { I32, assembleWasmModule, i32Const, uleb, wasmName } from "./n1-wasm-programs.js";

/** Wire values the program passes to `runtime_net`. */
const Wire = { INET4: 1, DGRAM: 2, UDP: 17, INET4_ADDR_LEN: 7, ADDR_CAP: 32 } as const;
/** Import function indices, then the start function. */
const Fn = {
  SOCKET: 0,
  BIND: 1,
  GETSOCKNAME: 2,
  SENDTO: 3,
  RECVFROM: 4,
  FD_WRITE: 5,
  PROC_EXIT: 6,
  START: 7,
} as const;
/** Linear-memory layout. */
const Mem = {
  OUT_FD: 0,
  BOUND_LEN: 16,
  BOUND: 32,
  OUT_LEN: 64,
  OUT_FLAGS: 68,
  SHORT_LEN: 72,
  IOVEC: 80,
  NWRITTEN: 96,
  SOURCE: 512,
  SOURCE_LEN: 560,
  BIND_ADDR: 1024,
  PAYLOAD: 2048,
  SHORT_BUF: 3072,
  RECV_BUF: 4096,
  RECV_CAP: 1024,
  SHORT_CAP: 2,
} as const;
const SERVER = 0;
const CLIENT = 1;
const call = (fn: number) => [0x10, fn];
const load = (addr: number) => i32Const(addr).concat([0x28, 2, 0]);
const loadByte = (addr: number) => i32Const(addr).concat([0x2d, 0, 0]);
const store = (addr: number, value: readonly number[]) =>
  i32Const(addr).concat(value, [0x36, 2, 0]);
const getLocal = (index: number) => [0x20, index];
/** Exit with `code` when the i32 on the stack is nonzero. */
const exitIfSet = (code: number) => [0x04, 0x40].concat(i32Const(code), call(Fn.PROC_EXIT), [0x0b]);
const exitUnless = (value: readonly number[], expected: number, code: number) =>
  value.concat(i32Const(expected), [0x47], exitIfSet(code));
/** `local = socket(INET4, DGRAM, protocol, OUT_FD)`, exiting with `code` on failure. */
const openSocket = (local: number, protocol: number, code: number) =>
  i32Const(Wire.INET4)
    .concat(i32Const(Wire.DGRAM), i32Const(protocol), i32Const(Mem.OUT_FD), call(Fn.SOCKET))
    .concat(exitIfSet(code), load(Mem.OUT_FD), [0x21, local]);
/** `sendto(client, payload, length, 0, bound, boundLen, OUT_LEN)`. */
const sendPayload = (length: number, code: number) =>
  getLocal(CLIENT)
    .concat(i32Const(Mem.PAYLOAD), i32Const(length), i32Const(0), i32Const(Mem.BOUND))
    .concat(load(Mem.BOUND_LEN), i32Const(Mem.OUT_LEN), call(Fn.SENDTO), exitIfSet(code));

/**
 * UDP loopback over `runtime_net`: binds 127.0.0.1:0, sends `payload` from a second socket with
 * `sendto`, receives it with `recvfrom` and checks the IPv4 source and empty output flags, then
 * receives a second copy into a 2-byte buffer and checks `MSG_TRUNC`. Writes the first datagram
 * to stdout and exits 0; any failed step exits with its own code.
 */
export function buildNetUdpLoopbackWasm(payload = "udp-loopback-ok"): Uint8Array<ArrayBuffer> {
  const payloadBytes = Array.from(new TextEncoder().encode(payload));
  const bindAddr = [Wire.INET4, 0, 0, 127, 0, 0, 1];
  const types = [
    [0x60, 4, I32, I32, I32, I32, 1, I32], // socket, fd_write
    [0x60, 3, I32, I32, I32, 1, I32], // bind, getsockname
    [0x60, 7, I32, I32, I32, I32, I32, I32, I32, 1, I32], // sendto
    [0x60, 8, I32, I32, I32, I32, I32, I32, I32, I32, 1, I32], // recvfrom
    [0x60, 1, I32, 0], // proc_exit
    [0x60, 0, 0], // _start
  ];
  const net = (name: string, type: number) =>
    wasmName("runtime_net").concat(wasmName(name), [0x00, type]);
  const wasi = (name: string, type: number) =>
    wasmName("wasi_snapshot_preview1").concat(wasmName(name), [0x00, type]);
  const imports = [
    net("socket", 0),
    net("bind", 1),
    net("getsockname", 1),
    net("sendto", 2),
    net("recvfrom", 3),
    wasi("fd_write", 0),
    wasi("proc_exit", 4),
  ];
  const body = [0x01, 0x02, I32].concat(
    openSocket(SERVER, Wire.UDP, 20),
    getLocal(SERVER),
    i32Const(Mem.BIND_ADDR),
    i32Const(Wire.INET4_ADDR_LEN),
    call(Fn.BIND),
    exitIfSet(21),
    store(Mem.BOUND_LEN, i32Const(Wire.ADDR_CAP)),
    getLocal(SERVER),
    i32Const(Mem.BOUND),
    i32Const(Mem.BOUND_LEN),
    call(Fn.GETSOCKNAME),
    exitIfSet(22),
    openSocket(CLIENT, 0, 23),
    sendPayload(payloadBytes.length, 24),
    // recvfrom(server, RECV_BUF, RECV_CAP, 0, SOURCE, SOURCE_LEN, OUT_LEN, OUT_FLAGS)
    store(Mem.SOURCE_LEN, i32Const(Wire.ADDR_CAP)),
    getLocal(SERVER),
    i32Const(Mem.RECV_BUF),
    i32Const(Mem.RECV_CAP),
    i32Const(0),
    i32Const(Mem.SOURCE),
    i32Const(Mem.SOURCE_LEN),
    i32Const(Mem.OUT_LEN),
    i32Const(Mem.OUT_FLAGS),
    call(Fn.RECVFROM),
    exitIfSet(25),
    exitUnless(load(Mem.OUT_FLAGS), 0, 26),
    exitUnless(load(Mem.SOURCE_LEN), Wire.INET4_ADDR_LEN, 27),
    exitUnless(loadByte(Mem.SOURCE), Wire.INET4, 28),
    sendPayload(payloadBytes.length, 29),
    // recvfrom(server, SHORT_BUF, SHORT_CAP, 0, 0, 0, SHORT_LEN, OUT_FLAGS)
    getLocal(SERVER),
    i32Const(Mem.SHORT_BUF),
    i32Const(Mem.SHORT_CAP),
    i32Const(0),
    i32Const(0),
    i32Const(0),
    i32Const(Mem.SHORT_LEN),
    i32Const(Mem.OUT_FLAGS),
    call(Fn.RECVFROM),
    exitIfSet(30),
    exitUnless(load(Mem.OUT_FLAGS), NET_MSG_TRUNC, 31),
    exitUnless(load(Mem.SHORT_LEN), Mem.SHORT_CAP, 32),
    // fd_write(1, iovec{RECV_BUF, OUT_LEN}, 1, NWRITTEN)
    store(Mem.IOVEC, i32Const(Mem.RECV_BUF)),
    store(Mem.IOVEC + 4, load(Mem.OUT_LEN)),
    i32Const(1),
    i32Const(Mem.IOVEC),
    i32Const(1),
    i32Const(Mem.NWRITTEN),
    call(Fn.FD_WRITE),
    exitIfSet(33),
    i32Const(0),
    call(Fn.PROC_EXIT),
    [0x0b],
  );
  const segment = (addr: number, bytes: readonly number[]) =>
    [0x00].concat(i32Const(addr), [0x0b], uleb(bytes.length), bytes);
  return assembleWasmModule({
    types,
    imports,
    startTypeIndex: 5,
    startFuncIndex: Fn.START,
    body,
    dataSegments: [segment(Mem.BIND_ADDR, bindAddr), segment(Mem.PAYLOAD, payloadBytes)],
  });
}
