const enc = new TextEncoder();
const I32 = 0x7f;

function uleb(value: number): number[] {
  const out: number[] = [];
  do {
    const byte = value & 0x7f;
    value >>>= 7;
    out.push(value ? byte | 0x80 : byte);
  } while (value);
  return out;
}

function sleb(value: number): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = value & 0x7f;
    value >>= 7;
    const done = (value === 0 && !(byte & 0x40)) || (value === -1 && (byte & 0x40) !== 0);
    out.push(done ? byte : byte | 0x80);
    if (done) return out;
  }
}

function wasmName(text: string): number[] {
  const raw = Array.from(enc.encode(text));
  return uleb(raw.length).concat(raw);
}

function wasmVec(items: readonly (readonly number[])[]): number[] {
  return uleb(items.length).concat(...items);
}

function wasmSection(id: number, payload: readonly number[]): number[] {
  return [id].concat(uleb(payload.length), payload);
}

const i32Const = (n: number) => [0x41].concat(sleb(n));

function assembleWasmModule(spec: {
  readonly types: readonly (readonly number[])[];
  readonly imports: readonly (readonly number[])[];
  readonly startTypeIndex: number;
  readonly startFuncIndex: number;
  readonly body: readonly number[];
  readonly dataSegments?: readonly (readonly number[])[];
}): Uint8Array<ArrayBuffer> {
  const sections = [
    wasmSection(1, wasmVec(spec.types)),
    wasmSection(2, wasmVec(spec.imports)),
    wasmSection(3, wasmVec([[spec.startTypeIndex]])),
    wasmSection(5, [1, 0, 1]),
    wasmSection(
      7,
      wasmVec([
        wasmName("memory").concat([0x02, 0]),
        wasmName("_start").concat([0x00, spec.startFuncIndex]),
      ]),
    ),
    wasmSection(10, wasmVec([uleb(spec.body.length).concat(spec.body)])),
  ];
  if (spec.dataSegments?.length) sections.push(wasmSection(11, wasmVec(spec.dataSegments)));
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(...sections));
}

/**
 * Pure WASI Preview1 echo binary (ZERO `runtime_net` imports):
 * copies stdin (fd 0) to stdout (fd 1) until EOF and exits 0.
 */
export function buildWasiEchoZeroNetWasm(): Uint8Array<ArrayBuffer> {
  const types = [
    [0x60, 4, I32, I32, I32, I32, 1, I32],
    [0x60, 1, I32, 0],
    [0x60, 0, 0],
  ];
  const imports = [
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_read"), [0x00, 0]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_write"), [0x00, 0]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("proc_exit"), [0x00, 1]),
  ];
  const body = [
    0x01,
    0x01,
    I32,
    0x02,
    0x40,
    0x03,
    0x40,
    ...i32Const(0),
    ...i32Const(256),
    0x36,
    2,
    0,
    ...i32Const(4),
    ...i32Const(1024),
    0x36,
    2,
    0,
    ...i32Const(0),
    ...i32Const(0),
    ...i32Const(1),
    ...i32Const(16),
    0x10,
    0,
    0x04,
    0x40,
    ...i32Const(1),
    0x10,
    2,
    0x0b,
    ...i32Const(16),
    0x28,
    2,
    0,
    0x22,
    0,
    0x45,
    0x0d,
    1,
    ...i32Const(32),
    ...i32Const(256),
    0x36,
    2,
    0,
    ...i32Const(36),
    0x20,
    0,
    0x36,
    2,
    0,
    ...i32Const(1),
    ...i32Const(32),
    ...i32Const(1),
    ...i32Const(48),
    0x10,
    1,
    0x04,
    0x40,
    ...i32Const(2),
    0x10,
    2,
    0x0b,
    0x0c,
    0,
    0x0b,
    0x0b,
    ...i32Const(0),
    0x10,
    2,
    0x0b,
  ];
  return assembleWasmModule({
    types,
    imports,
    startTypeIndex: 2,
    startFuncIndex: 3,
    body,
  });
}

/**
 * Parent Wasm binary importing `runtime_net`, `runtime_proc`, and `wasi_snapshot_preview1`:
 * creates an `AF_UNIX` `socketpair`, spawns `/usr/bin/echo-fd` with `stdin=fd1, stdout=fd1`,
 * sends `payload`, shuts down write (`NET_SHUT_WR = 2`), reads echo back to stdout, and waits.
 */
export function buildNetParentSpawnEchoWasm(
  payload = "hello-via-inherited-socket",
): Uint8Array<ArrayBuffer> {
  const spawnJson = JSON.stringify({
    executable: "/usr/bin/echo-fd",
    argv: ["echo-fd"],
    env: {},
    cwd: "/",
    fds: [
      { child: 0, parent: 10 },
      { child: 1, parent: 10 },
      { child: 2, parent: 2 },
    ],
    job: 0,
  });
  const spawnBytes = enc.encode(spawnJson);
  const payloadBytes = enc.encode(payload);

  const types = [
    [0x60, 4, I32, I32, I32, I32, 1, I32],
    [0x60, 5, I32, I32, I32, I32, I32, 1, I32],
    [0x60, 2, I32, I32, 1, I32],
    [0x60, 3, I32, I32, I32, 1, I32],
    [0x60, 1, I32, 1, I32],
    [0x60, 1, I32, 0],
    [0x60, 0, 0],
  ];
  const imports = [
    wasmName("runtime_net").concat(wasmName("socketpair"), [0x00, 0]),
    wasmName("runtime_net").concat(wasmName("send"), [0x00, 1]),
    wasmName("runtime_net").concat(wasmName("recv"), [0x00, 1]),
    wasmName("runtime_net").concat(wasmName("shutdown"), [0x00, 2]),
    wasmName("runtime_proc").concat(wasmName("fd_dup"), [0x00, 3]),
    wasmName("runtime_proc").concat(wasmName("spawn"), [0x00, 2]),
    wasmName("runtime_proc").concat(wasmName("wait"), [0x00, 2]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_close"), [0x00, 4]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_write"), [0x00, 0]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("proc_exit"), [0x00, 5]),
  ];
  const failIfNonZero = (code: number) => [0x04, 0x40, ...i32Const(code), 0x10, 9, 0x0b];
  const body = [
    0x01,
    0x04,
    I32,
    ...i32Const(3),
    ...i32Const(1),
    ...i32Const(0),
    ...i32Const(0),
    0x10,
    0,
    ...failIfNonZero(10),
    ...i32Const(0),
    0x28,
    2,
    0,
    0x21,
    0,
    ...i32Const(4),
    0x28,
    2,
    0,
    0x21,
    1,
    0x20,
    1,
    ...i32Const(10),
    ...i32Const(0),
    0x10,
    4,
    ...i32Const(10),
    0x47,
    ...failIfNonZero(11),
    ...i32Const(1024),
    ...i32Const(spawnBytes.byteLength),
    0x10,
    5,
    0x22,
    2,
    ...i32Const(0),
    0x4c,
    ...failIfNonZero(12),
    0x20,
    1,
    0x10,
    7,
    0x1a,
    ...i32Const(10),
    0x10,
    7,
    0x1a,
    0x20,
    0,
    ...i32Const(2048),
    ...i32Const(payloadBytes.byteLength),
    ...i32Const(0),
    ...i32Const(16),
    0x10,
    1,
    ...failIfNonZero(13),
    0x20,
    0,
    ...i32Const(2),
    0x10,
    3,
    ...failIfNonZero(14),
    0x02,
    0x40,
    0x03,
    0x40,
    0x20,
    0,
    ...i32Const(4096),
    ...i32Const(1024),
    ...i32Const(0),
    ...i32Const(16),
    0x10,
    2,
    ...failIfNonZero(15),
    ...i32Const(16),
    0x28,
    2,
    0,
    0x22,
    3,
    0x45,
    0x0d,
    1,
    ...i32Const(48),
    ...i32Const(4096),
    0x36,
    2,
    0,
    ...i32Const(52),
    0x20,
    3,
    0x36,
    2,
    0,
    ...i32Const(1),
    ...i32Const(48),
    ...i32Const(1),
    ...i32Const(64),
    0x10,
    8,
    ...failIfNonZero(16),
    0x0c,
    0,
    0x0b,
    0x0b,
    0x20,
    0,
    0x10,
    7,
    0x1a,
    0x02,
    0x40,
    0x03,
    0x40,
    0x20,
    2,
    ...i32Const(32),
    0x10,
    6,
    0x22,
    3,
    ...i32Const(-6),
    0x46,
    0x0d,
    0,
    0x20,
    3,
    ...i32Const(0),
    0x48,
    ...failIfNonZero(17),
    0x0c,
    1,
    0x0b,
    0x0b,
    ...i32Const(0),
    0x10,
    9,
    0x0b,
  ];
  const dataSegments = [
    [0x00, ...i32Const(1024), 0x0b, ...uleb(spawnBytes.byteLength), ...Array.from(spawnBytes)],
    [0x00, ...i32Const(2048), 0x0b, ...uleb(payloadBytes.byteLength), ...Array.from(payloadBytes)],
  ];
  return assembleWasmModule({
    types,
    imports,
    startTypeIndex: 6,
    startFuncIndex: 10,
    body,
    dataSegments,
  });
}

/**
 * Self-contained IPv4 TCP loopback round-trip binary (`runtime_net` only + WASI stdout/exit):
 * `socket` -> `bind(127.0.0.1:0)` -> `listen` -> `getsockname` -> client `socket` -> `connect`
 * -> `accept4` -> `send("tcp-loopback-ok")` -> `recv` -> writes received bytes to stdout!
 */
export function buildNetTcpLoopbackWasm(payload = "tcp-loopback-ok"): Uint8Array<ArrayBuffer> {
  // Wire sockaddr for 127.0.0.1:0: [domain=1, portHi=0, portLo=0, 127, 0, 0, 1] (7 bytes)
  const bindAddr = [1, 0, 0, 127, 0, 0, 1];
  const payloadBytes = enc.encode(payload);

  const types = [
    [0x60, 4, I32, I32, I32, I32, 1, I32], // 0: socket, fd_write
    [0x60, 3, I32, I32, I32, 1, I32], // 1: bind, connect, getsockname
    [0x60, 2, I32, I32, 1, I32], // 2: listen
    [0x60, 5, I32, I32, I32, I32, I32, 1, I32], // 3: accept4, send, recv
    [0x60, 1, I32, 1, I32], // 4: fd_close
    [0x60, 1, I32, 0], // 5: proc_exit
    [0x60, 0, 0], // 6: _start
  ];
  // 0: socket, 1: bind, 2: listen, 3: getsockname, 4: connect, 5: accept4, 6: send, 7: recv, 8: fd_close, 9: fd_write, 10: proc_exit
  const imports = [
    wasmName("runtime_net").concat(wasmName("socket"), [0x00, 0]),
    wasmName("runtime_net").concat(wasmName("bind"), [0x00, 1]),
    wasmName("runtime_net").concat(wasmName("listen"), [0x00, 2]),
    wasmName("runtime_net").concat(wasmName("getsockname"), [0x00, 1]),
    wasmName("runtime_net").concat(wasmName("connect"), [0x00, 1]),
    wasmName("runtime_net").concat(wasmName("accept4"), [0x00, 3]),
    wasmName("runtime_net").concat(wasmName("send"), [0x00, 3]),
    wasmName("runtime_net").concat(wasmName("recv"), [0x00, 3]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_close"), [0x00, 4]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_write"), [0x00, 0]),
    wasmName("wasi_snapshot_preview1").concat(wasmName("proc_exit"), [0x00, 5]),
  ];
  const failIfNonZero = (code: number) => [0x04, 0x40, ...i32Const(code), 0x10, 10, 0x0b];
  // Memory:
  // 0: outFd, 16: addrLen, 32: boundAddr[32], 64: outLen, 80: wiovec, 96: nwritten
  // 1024: bindAddr[7], 2048: payload, 4096: recvBuf
  // Locals: 0=srvFd, 1=cliFd, 2=accFd, 3=nread
  const body = [
    0x01,
    0x04,
    I32,
    // srv = socket(1, 1, 6, 0)
    ...i32Const(1),
    ...i32Const(1),
    ...i32Const(6),
    ...i32Const(0),
    0x10,
    0,
    ...failIfNonZero(20),
    ...i32Const(0),
    0x28,
    2,
    0,
    0x21,
    0,
    // bind(srv, 1024, 7)
    0x20,
    0,
    ...i32Const(1024),
    ...i32Const(7),
    0x10,
    1,
    ...failIfNonZero(21),
    // listen(srv, 8)
    0x20,
    0,
    ...i32Const(8),
    0x10,
    2,
    ...failIfNonZero(22),
    // *(u32*)16 = 32; getsockname(srv, 32, 16)
    ...i32Const(16),
    ...i32Const(32),
    0x36,
    2,
    0,
    0x20,
    0,
    ...i32Const(32),
    ...i32Const(16),
    0x10,
    3,
    ...failIfNonZero(23),
    // cli = socket(1, 1, 6, 0)
    ...i32Const(1),
    ...i32Const(1),
    ...i32Const(6),
    ...i32Const(0),
    0x10,
    0,
    ...failIfNonZero(24),
    ...i32Const(0),
    0x28,
    2,
    0,
    0x21,
    1,
    // connect(cli, 32, *(u32*)16)
    0x20,
    1,
    ...i32Const(32),
    ...i32Const(16),
    0x28,
    2,
    0,
    0x10,
    4,
    ...failIfNonZero(25),
    // acc = accept4(srv, 0, 0, 0, 0)
    0x20,
    0,
    ...i32Const(0),
    ...i32Const(0),
    ...i32Const(0),
    ...i32Const(0),
    0x10,
    5,
    ...failIfNonZero(26),
    ...i32Const(0),
    0x28,
    2,
    0,
    0x21,
    2,
    // send(cli, 2048, payloadLen, 0, 64)
    0x20,
    1,
    ...i32Const(2048),
    ...i32Const(payloadBytes.byteLength),
    ...i32Const(0),
    ...i32Const(64),
    0x10,
    6,
    ...failIfNonZero(27),
    // recv(acc, 4096, 1024, 0, 64)
    0x20,
    2,
    ...i32Const(4096),
    ...i32Const(1024),
    ...i32Const(0),
    ...i32Const(64),
    0x10,
    7,
    ...failIfNonZero(28),
    ...i32Const(64),
    0x28,
    2,
    0,
    0x21,
    3,
    // write stdout
    ...i32Const(80),
    ...i32Const(4096),
    0x36,
    2,
    0,
    ...i32Const(84),
    0x20,
    3,
    0x36,
    2,
    0,
    ...i32Const(1),
    ...i32Const(80),
    ...i32Const(1),
    ...i32Const(96),
    0x10,
    9,
    ...failIfNonZero(29),
    // close all 3 fds
    0x20,
    2,
    0x10,
    8,
    0x1a,
    0x20,
    1,
    0x10,
    8,
    0x1a,
    0x20,
    0,
    0x10,
    8,
    0x1a,
    ...i32Const(0),
    0x10,
    10,
    0x0b,
  ];
  const dataSegments = [
    [0x00, ...i32Const(1024), 0x0b, ...uleb(bindAddr.length), ...bindAddr],
    [0x00, ...i32Const(2048), 0x0b, ...uleb(payloadBytes.byteLength), ...Array.from(payloadBytes)],
  ];
  return assembleWasmModule({
    types,
    imports,
    startTypeIndex: 6,
    startFuncIndex: 11,
    body,
    dataSegments,
  });
}

/**
 * Phase 1 fork child `SIGPIPE` Wasm binary importing `runtime_net`, `runtime_proc`, and WASI P1:
 * creates a broken `AF_UNIX` socketpair, forks via `fork_begin`, writes in child via `runtime_net.send`,
 * and lands back in parent to `wait` on the child and emit raw `[kind: u32le, value: u32le]` to stdout.
 */
export function buildNetForkChildSigpipeWasm(
  mode: "default" | "ignore" | "post-landing-trap",
): Uint8Array<ArrayBuffer> {
  const boomBytes = enc.encode("boom");
  const types = [
    [0x60, 4, I32, I32, I32, I32, 1, I32], // 0: socketpair, fd_write
    [0x60, 5, I32, I32, I32, I32, I32, 1, I32], // 1: send
    [0x60, 2, I32, I32, 1, I32], // 2: shutdown, wait, signal
    [0x60, 0, 1, I32], // 3: fork_begin, fork_restore
    [0x60, 1, I32, 1, I32], // 4: fork_exit, fd_close
    [0x60, 1, I32, 0], // 5: proc_exit
    [0x60, 0, 0], // 6: _start
  ];
  const imports = [
    wasmName("runtime_net").concat(wasmName("socketpair"), [0x00, 0]), // 0
    wasmName("runtime_net").concat(wasmName("send"), [0x00, 1]), // 1
    wasmName("runtime_net").concat(wasmName("shutdown"), [0x00, 2]), // 2
    wasmName("runtime_proc").concat(wasmName("fork_begin"), [0x00, 3]), // 3
    wasmName("runtime_proc").concat(wasmName("fork_exit"), [0x00, 4]), // 4
    wasmName("runtime_proc").concat(wasmName("fork_restore"), [0x00, 3]), // 5
    wasmName("runtime_proc").concat(wasmName("wait"), [0x00, 2]), // 6
    wasmName("runtime_proc").concat(wasmName("signal"), [0x00, 2]), // 7
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_close"), [0x00, 4]), // 8
    wasmName("wasi_snapshot_preview1").concat(wasmName("fd_write"), [0x00, 0]), // 9
    wasmName("wasi_snapshot_preview1").concat(wasmName("proc_exit"), [0x00, 5]), // 10
  ];
  const failIfNonZero = (code: number) => [0x04, 0x40, ...i32Const(code), 0x10, 10, 0x0b];
  const ignoreSetup =
    mode === "ignore" ? [...i32Const(13), ...i32Const(1), 0x10, 7, ...failIfNonZero(11)] : [];
  let afterSendInChild: number[];
  if (mode === "ignore") {
    // Child survived SIGPIPE: exit child cleanly with send's errno (64 = EPIPE), then restore parent.
    afterSendInChild = [0x20, 3, 0x10, 4, 0x1a];
  } else if (mode === "post-landing-trap") {
    // Child already landed on SIGPIPE: calling runtime_net.shutdown before fork_restore MUST trap!
    afterSendInChild = [0x20, 0, ...i32Const(2), 0x10, 2, 0x1a];
  } else {
    // Default SIGPIPE already committed signaled exit + pendingLanding: restore parent immediately.
    afterSendInChild = [];
  }
  const body = [
    0x01,
    0x04,
    I32, // locals: 0=fd0, 1=fd1, 2=childPid, 3=sendErrno
    // socketpair(AF_UNIX=3, SOCK_STREAM=1, 0, 0)
    ...i32Const(3),
    ...i32Const(1),
    ...i32Const(0),
    ...i32Const(0),
    0x10,
    0,
    ...failIfNonZero(10),
    ...i32Const(0),
    0x28,
    2,
    0,
    0x21,
    0,
    ...i32Const(4),
    0x28,
    2,
    0,
    0x21,
    1,
    // fd_close(fd1) so sending on fd0 hits EPIPE
    0x20,
    1,
    0x10,
    8,
    0x1a,
    ...ignoreSetup,
    // fork_begin() -> 0 in child
    0x10,
    3,
    ...failIfNonZero(12),
    // Child sends "boom" on broken fd0 (flags=0 -> triggers SIGPIPE)
    0x20,
    0,
    ...i32Const(128),
    ...i32Const(boomBytes.byteLength),
    ...i32Const(0),
    ...i32Const(16),
    0x10,
    1,
    0x21,
    3,
    ...afterSendInChild,
    // fork_restore() -> returns childPid in local 2
    0x10,
    5,
    0x22,
    2,
    ...i32Const(0),
    0x4c,
    ...failIfNonZero(13),
    // wait(childPid, 32) -> writes [kind: u32, value: u32] at offset 32 (loop on -EAGAIN = -6)
    0x02,
    0x40,
    0x03,
    0x40,
    0x20,
    2,
    ...i32Const(32),
    0x10,
    6,
    0x22,
    3,
    ...i32Const(-6),
    0x46,
    0x0d,
    0,
    0x20,
    3,
    ...i32Const(0),
    0x48,
    ...failIfNonZero(14),
    0x0c,
    1,
    0x0b,
    0x0b,
    // fd_write(1, iov@48 -> buf@32 len=8, nwritten@64)
    ...i32Const(48),
    ...i32Const(32),
    0x36,
    2,
    0,
    ...i32Const(52),
    ...i32Const(8),
    0x36,
    2,
    0,
    ...i32Const(1),
    ...i32Const(48),
    ...i32Const(1),
    ...i32Const(64),
    0x10,
    9,
    ...failIfNonZero(15),
    0x20,
    0,
    0x10,
    8,
    0x1a,
    ...i32Const(0),
    0x10,
    10,
    0x0b,
  ];
  const dataSegments = [
    [0x00, ...i32Const(128), 0x0b, ...uleb(boomBytes.byteLength), ...Array.from(boomBytes)],
  ];
  return assembleWasmModule({
    types,
    imports,
    startTypeIndex: 6,
    startFuncIndex: 11,
    body,
    dataSegments,
  });
}
