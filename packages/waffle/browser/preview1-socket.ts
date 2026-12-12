import { ProcessError, ProcessErrno } from "../core/control/errors.js"
import { EAGAIN, EBADF, EHOSTUNREACH, EIO, ENOTSUP, EPIPE } from "../core/control/errno.js"
import { socketPollState } from "../core/wasi/poll-state.js"
import { wasiErrnoFromCode } from "../core/control/errno-names.js"
import { guardedStream } from "./guarded-stream.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_SHUTDOWN,
  RIGHT_SOCK_ACCEPT,
} from "../core/rights.js"
import type { DescriptorTable, Readiness, Stream } from "../core/descriptors.js"
import { Riflags, type StreamReceive } from "../core/sock-flags.js"
import { NetHost } from "./net/host.js"
import { AGAIN, BADF, type NetRequest } from "./net/protocol.js"
import type { Preview1NetworkConnection } from "./preview1-network-types.js"
import {
  isInstance,
  reflectApply,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
  atomicsLoad,
  Uint8ArrayConstructor,
} from "../proc/intrinsics.js"

const errno = (code: string | undefined) =>
  code === "ENOTFOUND" ? EHOSTUNREACH : wasiErrnoFromCode(code, EIO)
const empty = new Uint8ArrayConstructor(0)
function errorCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("code" in value)) return
  return typeof value.code === "string" ? value.code : undefined
}

/** Preserve unexpected failures for the normal WASI exception boundary. */
function controlRefusal(error: unknown): number {
  if (isInstance(error, ProcessError) && error.errno === ProcessErrno.NOMEM) return error.errno
  throw error
}

/** One descriptor description. Duplicated fds share this handle, flags and close lifetime. */
class SocketStream implements Stream {
  readonly kind = "socket"
  readonly suppressSigpipe = true
  fdflags = 0
  protected closed = false
  private reportedOpenFailure = false
  constructor(
    protected readonly host: NetHost,
    protected readonly handle: number,
    protected readonly initialError: number,
    protected readonly checkActive: () => void,
    protected readonly wait: (word: Int32Array, expected: number) => void,
  ) {}
  get notification(): Int32Array {
    return this.host.notification
  }
  readiness(): Readiness {
    this.checkActive()
    if (this.closed)
      return { readable: true, writable: true, hangup: true, nbytes: 0, error: EBADF }
    // A connect that failed when the socket opened shut both directions, with its error pending.
    if (this.initialError)
      return {
        readable: true,
        writable: true,
        hangup: true,
        nbytes: 0,
        poll: socketPollState({ readable: true, writable: true, hangup: true, error: true }),
        error: this.initialError,
      }
    let state
    try {
      state = this.host.socketState(this.handle)
    } catch (error) {
      return {
        readable: false,
        writable: false,
        hangup: false,
        nbytes: 0,
        error: controlRefusal(error),
      }
    }
    const error = state.error ? errno(state.error) : undefined
    // A handle the host no longer knows is a closed descriptor, not a socket error.
    if (error === EBADF) return { ...state, error }
    return { ...state, poll: socketPollState({ ...state, error: error !== undefined }), error }
  }
  private result(result: number): number {
    if (result >= 0) return result
    if (result === AGAIN) return -EAGAIN
    if (result === BADF) return -EBADF
    // The host reports a reset once, so its error, not the readiness, names what failed.
    const detail = this.host.error(0)
    if (typeof detail === "number") return -EBADF
    return -errno(errorCode(JSON.parse(detail)))
  }
  protected io(operation: () => number, blocking: boolean): number {
    for (;;) {
      this.checkActive()
      const word = this.notification
      const observed = atomicsLoad(word, 0)
      const result = operation()
      if (result !== -EAGAIN || !blocking) return result
      this.wait(word, observed)
    }
  }
  tryRead(chunks: readonly Uint8Array[], copied = 0): number {
    if (this.closed) return -EBADF
    if (this.initialError) return -this.initialError
    let total = 0
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!
      const length = typedArrayLength(chunk)
      if (!length) continue
      const data = this.host.read(this.handle, length, copied + total)
      if (typeof data === "number") return total || this.result(data)
      typedArraySet(chunk, data)
      total += typedArrayLength(data)
      if (typedArrayLength(data) < length) break
    }
    return total
  }
  read(chunks: readonly Uint8Array[]): number {
    return this.receive(chunks, false)
  }
  /** Bridged TCP streams take `RECV_WAITALL`; they have no peek. */
  recv(chunks: readonly Uint8Array[], riflags: number): StreamReceive | number {
    if (riflags & Riflags.RECV_PEEK) return -ENOTSUP
    const count = this.receive(chunks, (riflags & Riflags.RECV_WAITALL) !== 0)
    return count < 0 ? count : { count, truncated: false }
  }
  private receive(chunks: readonly Uint8Array[], waitall: boolean): number {
    const blocking = !(this.fdflags & 4)
    if (!waitall) return this.io(() => this.tryRead(chunks), blocking)
    let total = 0
    for (let i = 0; i < chunks.length; i++) {
      const count = this.readAll(chunks[i]!, blocking, total)
      if (count < 0) return total || count
      total += count
      if (count < typedArrayLength(chunks[i]!)) break
    }
    return total
  }
  /** Fill `chunk` after the call already copied `copied` bytes into earlier chunks. */
  private readAll(chunk: Uint8Array, blocking: boolean, copied: number): number {
    let total = 0
    while (total < typedArrayLength(chunk)) {
      const remaining = typedArraySubarray(chunk, total)
      const count = this.io(() => this.tryRead([remaining], copied + total), blocking)
      if (count <= 0) return total || count
      total += count
    }
    return total
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    if (this.closed || this.reportedOpenFailure) return -EPIPE
    if (this.initialError) {
      this.reportedOpenFailure = true
      return -this.initialError
    }
    let total = 0
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!
      if (!typedArrayLength(chunk)) continue
      const count = this.writeOne(chunk, total)
      if (count < 0) return total || count
      total += count
      if (count < typedArrayLength(chunk)) break
    }
    return total || this.writeOne(empty, 0)
  }
  private writeOne(chunk: Uint8Array, total: number): number {
    try {
      return this.result(this.host.write(this.handle, chunk, total))
    } catch (error) {
      return -controlRefusal(error)
    }
  }
  write(chunks: readonly Uint8Array[]): number {
    return this.io(() => this.tryWrite(chunks), true)
  }
  shutdown(how: number): number {
    this.checkActive()
    if (this.closed) return -EBADF
    if (this.initialError) return -this.initialError
    if (how & 1) this.host.shutdownRead(this.handle)
    if (how & 2) this.host.shutdown(this.handle)
    return 0
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.handle > 0) this.host.close(this.handle)
  }
}

class ListenerStream extends SocketStream {
  constructor(
    host: NetHost,
    handle: number,
    initialError: number,
    checkActive: () => void,
    wait: (word: Int32Array, expected: number) => void,
    private readonly checkIoActive: () => void,
  ) {
    super(host, handle, initialError, checkActive, wait)
  }
  override tryRead(): number {
    return -(this.initialError || 53)
  }
  override tryWrite(): number {
    return -(this.initialError || 53)
  }
  override recv(): number {
    return this.tryRead()
  }
  override shutdown(): number {
    return -(this.initialError || 53)
  }
  accept(flags: number): Stream | number {
    if (this.closed) return -EBADF
    if (this.initialError) return -this.initialError
    const handle = this.io(
      () => {
        try {
          const result = this.host.accept(this.handle)
          if (result === AGAIN) return -EAGAIN
          return result === BADF ? -EBADF : result
        } catch (error) {
          return -controlRefusal(error)
        }
      },
      !(this.fdflags & 4),
    )
    if (handle < 0) return handle
    const stream = new SocketStream(this.host, handle, 0, this.checkActive, this.wait)
    stream.fdflags = flags
    return guardedStream(stream, this.checkIoActive)
  }
}

/** Runs only in the receiving worker before instantiation. The port sends requests, never secrets. */
export function attachPreview1Sockets(
  connection: Preview1NetworkConnection,
  checkActive: () => void,
  wait: (word: Int32Array, expected: number) => void,
) {
  const port = connection.port
  const send = port.postMessage
  const close = port.close
  const host = new NetHost(
    connection.ring,
    (request: NetRequest, transfer?: Transferable[]) => {
      reflectApply(send, port, [request, transfer ?? []])
    },
    undefined,
    { shared: true },
  )
  return {
    install(descriptors: DescriptorTable, checkIoActive: () => void) {
      const rights =
        RIGHT_FD_READ |
        RIGHT_FD_WRITE |
        RIGHT_FD_FDSTAT_SET_FLAGS |
        RIGHT_FD_FILESTAT_GET |
        RIGHT_POLL_FD_READWRITE |
        RIGHT_SOCK_SHUTDOWN
      for (let i = 0; i < connection.sockets.length; i++) {
        checkActive()
        const binding = connection.sockets[i]!
        const listening = "listen" in binding.socket
        const target = listening ? binding.socket.listen : binding.socket.connect
        const handle = listening
          ? host.listen(target.host, target.port)
          : host.connect(target.host, target.port)
        const failure = handle < 0 ? errno(errorCode(JSON.parse(String(host.error(0))))) : 0
        const stream = listening
          ? new ListenerStream(host, handle, failure, checkActive, wait, checkIoActive)
          : new SocketStream(host, handle, failure, checkActive, wait)
        descriptors.close(binding.fd)
        descriptors.openAt(
          binding.fd,
          guardedStream(stream, checkIoActive),
          listening ? rights | RIGHT_SOCK_ACCEPT : rights,
          0n,
        )
      }
    },
    dispose() {
      try {
        host.dispose()
      } finally {
        reflectApply(close, port, [])
      }
    },
  }
}
