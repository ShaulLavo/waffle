import { expect, test } from "bun:test"
import { NetHost } from "../browser/net/host.js"
import { IpFamily, TcpReplyCell, TcpReplyDone } from "../browser/net/net-constants.js"
import { Kind, NetRequestType, OK, type NetRequest } from "../browser/net/protocol.js"
import { createRing, RingWriter } from "../browser/net/ring.js"
import { createSharedControlAllocator, installSharedControlAllocator } from "../memory/control.js"
import { atomicsStore, Int32ArrayConstructor } from "../proc/intrinsics.js"
import { replaceNativeProperty } from "./fixtures/native-property.js"

// A synchronous transport answers with captured operations, just as a different realm would.
// Only the guest's handling of the read counter and reply cells is under observation here.
function respond(request: NetRequest) {
  if (!("reply" in request)) return
  const reply = new Int32ArrayConstructor(request.reply)
  atomicsStore(reply, TcpReplyCell.Status, OK)
  atomicsStore(reply, TcpReplyCell.Value, request.type === NetRequestType.TCP_LISTEN ? 32173 : 0)
  atomicsStore(reply, TcpReplyCell.Done, TcpReplyDone.Ready)
}

function observe(controls: ReadonlySet<ArrayBufferLike>) {
  const accesses: string[] = []
  const restores: (() => void)[] = []
  const observeMap = (value: unknown) => {
    if (value && typeof value === "object" && "readCount" in value && value.readCount)
      accesses.push("map")
  }
  const restore = () => {
    for (let i = restores.length - 1; i >= 0; i--) restores[i]!()
  }
  try {
    const get = Map.prototype.get
    const set = Map.prototype.set
    restores.push(
      replaceNativeProperty(Map.prototype, "get", {
        value(this: Map<unknown, unknown>, key: unknown) {
          const value: unknown = Reflect.apply(get, this, [key])
          observeMap(value)
          return value
        },
      }),
    )
    restores.push(
      replaceNativeProperty(Map.prototype, "set", {
        value(this: Map<unknown, unknown>, key: unknown, value: unknown) {
          observeMap(value)
          return Reflect.apply(set, this, [key, value])
        },
      }),
    )
    restores.push(
      replaceNativeProperty(globalThis, "Int32Array", {
        value: new Proxy(Int32Array, {
          construct(target, args, newTarget) {
            if (controls.has(args[0])) accesses.push("view")
            return Reflect.construct(target, args, newTarget)
          },
        }),
      }),
    )
    for (const op of ["load", "store", "wait"] as const) {
      const call = Atomics[op]
      restores.push(
        replaceNativeProperty(Atomics, op, {
          value: (...args: [Int32Array, number, number]) => {
            if (controls.has(args[0].buffer)) accesses.push(op)
            return Reflect.apply(call, Atomics, args)
          },
        }),
      )
    }
    return { accesses, restore }
  } catch (error) {
    restore()
    throw error
  }
}

test("accept, read and close keep shared control views out of guest builtins", async () => {
  const ring = createRing()
  const writer = new RingWriter(ring)
  const conn = 512
  const local = { address: "127.0.0.1", port: 32173, family: IpFamily.V4 }
  const peer = { ...local, port: 32174 }
  const data = new Uint8Array([7])
  const controls = new Set<ArrayBufferLike>()
  const restore = installSharedControlAllocator(
    createSharedControlAllocator({ kind: "unbounded" }, (buffer) => controls.add(buffer)),
  )
  const host = new NetHost(ring, respond, undefined, { shared: true })
  try {
    const listener = host.listen("localhost", 32173)
    await writer.write(
      listener,
      Kind.Conn,
      new TextEncoder().encode(JSON.stringify({ conn, local, peer })),
    )
    await writer.write(conn, Kind.Data, data)
    const hooks = observe(controls)
    try {
      const fd = host.accept(listener)
      expect(fd).toBe(conn)
      expect(host.read(fd, 1)).toEqual(data)
      host.socketState(fd)
      host.write(fd, data)
      expect(host.close(fd)).toBe(OK)
      expect(controls.size).toBe(2)
      expect(hooks.accesses).toEqual([])
      // Confirm that live lookups on the same backings really are detected.
      for (const buffer of controls) {
        const readCount = new Int32Array(buffer)
        new Map().set(conn, { readCount }).get(conn)
        Atomics.load(readCount, 0)
      }
      expect(hooks.accesses).toContain("map")
      expect(hooks.accesses).toContain("view")
      expect(hooks.accesses).toContain("load")
    } finally {
      hooks.restore()
    }
  } finally {
    restore()
    host.dispose()
    writer.dispose()
  }
})
