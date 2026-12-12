import { expect, test } from "bun:test"
import { NetHelper, NetNamespace } from "../browser/net/helper.js"
import { EVENTTYPE_FD_WRITE, EVENTTYPE_FD_STATE } from "../core/wasi/constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { pollEventFlags } from "../core/wasi/poll-state.js"
import { NetHost } from "../browser/net/host.js"
import { NetRequestType, type NetRequest, READ_COUNT_BYTES } from "../browser/net/protocol.js"
import { createRing, RingReader } from "../browser/net/ring.js"
import { attachPreview1Sockets } from "../browser/preview1-socket.js"
import { ECONNRESET, EIO, ENOMEM, EPIPE, SUCCESS } from "../core/control/errno.js"
import { Wasi } from "../core/wasi.js"
import {
  CONTROL_GRANT_STATE_BYTES,
  consumedControlBytes,
  createSharedControlAllocator,
  installSharedControlAllocator,
} from "../memory/control.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { TestVfs } from "./vfs-test-fs.js"

const module = guestModule("wasi_snapshot_preview1", [
  { name: "sock_accept", parameters: ["i32", "i32", "i32"] },
  { name: "sock_shutdown", parameters: ["i32", "i32"] },
  { name: "sock_send", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
])
const LISTENER = 3
const OUT = 32
const SENTINEL = 0xabcdef
const address = { host: "127.0.0.1", port: 32168 }
const payload = new Uint8Array([42])

async function fixture(resetOnSecondWrite = false) {
  const ns = await NetNamespace.create()
  const ring = createRing()
  const reader = new RingReader(ring)
  const clientRing = createRing()
  const noFetch = () => Promise.reject(new Error("no fetch"))
  const owner = new NetHelper(ring, noFetch, {}, ns)
  const other = new NetHelper(clientRing, noFetch, {}, ns)
  const client = new NetHost(clientRing, (message) => other.handle(message), undefined, {
    shared: true,
  })
  const channel = new MessageChannel()
  let writes = 0
  let clientFd = 0
  // Close between the two iovecs, inside the same syscall and before the reset can be published.
  channel.port2.postMessage = (message: NetRequest) => {
    if (resetOnSecondWrite && message.type === NetRequestType.TCP_WRITE && ++writes === 2)
      client.close(clientFd)
    owner.handle(message)
  }
  const sockets = attachPreview1Sockets(
    { ring, port: channel.port2, sockets: [{ fd: LISTENER, socket: { listen: address } }] },
    () => {},
    () => {
      throw new Error("unexpected blocking wait")
    },
  )
  const memory = new WebAssembly.Memory({ initial: 4 })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: new TestVfs(),
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    namespaces: { env: { memory } },
  })
  const close = () => {
    wasi.descriptors.dispose()
    sockets.dispose()
    channel.port1.close()
    client.dispose()
    owner.dispose()
    other.dispose()
    ns.dispose()
  }
  try {
    const instance = new WebAssembly.Instance(module, wasi.imports(module))
    wasi.start(instance)
    sockets.install(wasi.descriptors, () => {})
    const view = new DataView(memory.buffer)
    const words = new Uint32Array(memory.buffer)
    words.set([128, 1, 256, 1])
    view.setUint32(OUT, SENTINEL, true)
    const count = () => view.getUint32(OUT, true)
    const changed = async (before: number) => {
      const deadline = AbortSignal.timeout(10000)
      while (reader.generation() === before) {
        deadline.throwIfAborted()
        await Bun.sleep(1)
      }
    }
    const connect = async () => {
      const before = reader.generation()
      const fd = client.connect(address.host, address.port)
      expect(fd).toBeGreaterThan(0)
      await changed(before)
      return fd
    }
    clientFd = await connect()
    return {
      connect,
      close,
      count,
      changed,
      generation: () => reader.generation(),
      accept: () => guestFunction(instance, "sock_accept")(LISTENER, 0, OUT),
      read: (fd: number) => guestFunction(instance, "fd_read")(fd, 0, 1, OUT),
      send: (fd: number, n = 1) => guestFunction(instance, "sock_send")(fd, 0, n, 0, OUT),
      shutdown: (fd: number, how: number) => guestFunction(instance, "sock_shutdown")(fd, how),
      write: (fd: number, n = 1) => guestFunction(instance, "fd_write")(fd, 0, n, OUT),
      poll(fd: number, interest: number) {
        const input = 512
        const event = 640
        view.setUint8(input + 8, interest)
        view.setUint32(input + 16, fd, true)
        // A state-only interest on a healthy socket must stay silent. Pair it with a
        // writable subscription to complete the call without a clock.
        view.setUint8(input + 48 + 8, EVENTTYPE_FD_WRITE)
        view.setUint32(input + 48 + 16, fd, true)
        const errno = guestFunction(instance, "poll_oneoff")(input, event, 2, OUT)
        return {
          errno,
          count: count(),
          type: view.getUint8(event + 10),
          error: view.getUint16(event + 8, true),
          flags: view.getUint16(event + 24, true),
        }
      },
      async deliver() {
        const before = reader.generation()
        expect(client.write(clientFd, payload)).toBe(1)
        await changed(before)
      },
      async reset() {
        const before = reader.generation()
        client.close(clientFd)
        await changed(before)
      },
      byte: () => view.getUint8(128),
    }
  } catch (error) {
    close()
    throw error
  }
}

test.each([0, READ_COUNT_BYTES - 1])(
  "sock_accept with %i control bytes preserves the first child",
  async (limit) => {
    const f = await fixture()
    try {
      await f.deliver()
      await f.connect()
      const restore = installSharedControlAllocator(
        createSharedControlAllocator(
          { kind: "bounded", limit, state: new SharedArrayBuffer(CONTROL_GRANT_STATE_BYTES) },
          () => {},
        ),
      )
      try {
        expect(f.accept()).toBe(ENOMEM)
        expect(f.count()).toBe(SENTINEL)
      } finally {
        restore()
      }
      expect(f.accept()).toBe(SUCCESS)
      expect(f.read(f.count())).toBe(SUCCESS)
      expect(f.byte()).toBe(payload[0]!)
      expect(f.accept()).toBe(SUCCESS)
    } finally {
      f.close()
    }
  },
)

test("an unexpected accept failure retains the WASI I/O error mapping", async () => {
  const f = await fixture()
  const restore = installSharedControlAllocator(() => {
    throw new Error("unexpected allocator failure")
  })
  try {
    expect(f.accept()).toBe(EIO)
    expect(f.count()).toBe(SENTINEL)
  } finally {
    restore()
    f.close()
  }
})

test("sock_send returns partial progress and leaves the reset for the next call", async () => {
  const f = await fixture(true)
  try {
    expect(f.accept()).toBe(SUCCESS)
    const fd = f.count()
    const before = f.generation()
    expect(f.send(fd, 2)).toBe(SUCCESS)
    expect(f.count()).toBe(1)
    expect(f.send(fd)).toBe(ECONNRESET)
    expect(f.send(fd)).toBe(EPIPE)
    await f.changed(before)
    expect(f.read(fd)).toBe(SUCCESS)
    expect(f.count()).toBe(0)
  } finally {
    f.close()
  }
})

const SHUT_RD = 1
const SHUT_WR = 2
test.each([SHUT_RD, SHUT_WR])("a pending reset precedes local shutdown %i", async (how) => {
  const f = await fixture()
  try {
    expect(f.accept()).toBe(SUCCESS)
    const fd = f.count()
    expect(f.send(fd)).toBe(SUCCESS)
    expect(f.shutdown(fd, how)).toBe(SUCCESS)
    await f.reset()
    expect(how === SHUT_RD ? f.read(fd) : f.send(fd)).toBe(ECONNRESET)
    expect(f.read(fd)).toBe(SUCCESS)
    expect(f.count()).toBe(0)
    expect(f.send(fd)).toBe(EPIPE)
  } finally {
    f.close()
  }
})

function limitedGrant(limit: number) {
  const grant = {
    kind: "bounded" as const,
    limit,
    state: new SharedArrayBuffer(CONTROL_GRANT_STATE_BYTES),
  }
  const restore = installSharedControlAllocator(createSharedControlAllocator(grant, () => {}))
  return { grant, restore }
}

function withGrant(limit: number, run: () => void) {
  const { grant, restore } = limitedGrant(limit)
  try {
    run()
    return consumedControlBytes(grant)
  } finally {
    restore()
  }
}

test("accept needs only its read count after the host is attached", async () => {
  const f = await fixture()
  try {
    await f.deliver()
    await f.connect()
    const charged = withGrant(READ_COUNT_BYTES, () => {
      expect(f.accept()).toBe(SUCCESS)
      const fd = f.count()
      expect(f.accept()).toBe(ENOMEM)
      expect(f.count()).toBe(fd)
      expect(f.read(fd)).toBe(SUCCESS)
      expect(f.byte()).toBe(payload[0]!)
    })
    expect(charged).toBe(READ_COUNT_BYTES)
    expect(f.accept()).toBe(SUCCESS)
  } finally {
    f.close()
  }
})

test("read, write, send and FD_STATE poll leave the final four bytes for another accept", async () => {
  const f = await fixture()
  try {
    expect(f.accept()).toBe(SUCCESS)
    const fd = f.count()
    await f.connect()
    const { grant, restore } = limitedGrant(READ_COUNT_BYTES)
    try {
      for (let n = 0; n < 32; n++) {
        await f.deliver()
        expect(f.poll(fd, EVENTTYPE_FD_STATE)).toEqual({
          errno: SUCCESS,
          count: 1,
          type: EVENTTYPE_FD_WRITE,
          error: SUCCESS,
          flags: pollEventFlags(false, PollEvent.POLLIN | PollEvent.POLLOUT),
        })
        expect(f.read(fd)).toBe(SUCCESS)
        expect(f.count()).toBe(1)
        expect(f.byte()).toBe(payload[0]!)
        expect(f.write(fd, 2)).toBe(SUCCESS)
        expect(f.count()).toBe(2)
        expect(f.send(fd)).toBe(SUCCESS)
        expect(f.count()).toBe(1)
      }
      expect(consumedControlBytes(grant)).toBe(0)
      expect(f.accept()).toBe(SUCCESS)
      expect(consumedControlBytes(grant)).toBe(READ_COUNT_BYTES)
      expect(f.send(fd)).toBe(SUCCESS)
      expect(f.poll(fd, EVENTTYPE_FD_STATE).error).toBe(SUCCESS)
    } finally {
      restore()
    }
  } finally {
    f.close()
  }
})

test("state-only poll with an exhausted grant preserves a pending reset", async () => {
  const f = await fixture()
  try {
    expect(f.accept()).toBe(SUCCESS)
    const fd = f.count()
    expect(f.send(fd)).toBe(SUCCESS)
    await f.reset()
    withGrant(0, () => {
      expect(f.poll(fd, EVENTTYPE_FD_STATE)).toEqual({
        errno: SUCCESS,
        count: 2,
        type: EVENTTYPE_FD_STATE,
        error: ECONNRESET,
        flags: pollEventFlags(
          true,
          PollEvent.POLLIN | PollEvent.POLLOUT | PollEvent.POLLERR | PollEvent.POLLHUP,
        ),
      })
      expect(f.read(fd)).toBe(ECONNRESET)
      expect(f.read(fd)).toBe(SUCCESS)
      expect(f.count()).toBe(0)
      expect(f.send(fd)).toBe(EPIPE)
    })
  } finally {
    f.close()
  }
})
