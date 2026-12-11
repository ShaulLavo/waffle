import {
  abortSignalAborted,
  abortSignalReason,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWait,
  BigInt64ArrayConstructor,
  cancelTimeout,
  Int32ArrayConstructor,
  dataViewSetUint32,
  listenAbort,
  mapDelete,
  mapGet,
  mapSet,
  messageEventData,
  DataViewConstructor,
  objectKeys,
  PromiseConstructor,
  reflectApply,
  scheduleTimeout,
  sharedArrayBufferByteLength,
  Uint8ArrayConstructor,
  unlistenAbort,
} from "../proc/intrinsics.js"
import { WAIT32_BYTES, WAIT64_BYTES, type WaitWidth } from "../core/control/park-lane.js"
import {
  GroupErrno,
  GroupOp,
  MEMBER_CELL_BYTES,
  U32_BYTES,
  PAGE_BYTES,
  STARTUP_REVOKED,
  WAIT_ADDR,
  WAIT_CLOSED,
  WAIT_EPOCH,
  WAIT_WIDTH,
  WATCH_HEADER_WORDS,
  WATCH_SLOT_WORDS,
  type GroupLifetimeAck,
  type GroupLifetimeMessage,
  type MemoryGroupMemberRequest,
  CellFlag,
  ReplyCell,
  WATCH_FREE,
  WATCH_OWNER_SHIFT,
  WatchSlot,
  WATCH_LIVE,
  WATCH_NONE,
  WATCH_SEQUENCE,
} from "./protocol.js"
import { ProcessError } from "../core/control/errors.js"
import { holdLifetimeArm } from "../core/lifetime.js"
import { readDylinkMemoryInfo } from "../link/dylink.js"

// Captured before any guest code runs in this worker.
const postPort = MessagePort.prototype.postMessage
const closePort = MessagePort.prototype.close
const ownPropertyDescriptor = Object.getOwnPropertyDescriptor
const setPortHandler = ownPropertyDescriptor(MessagePort.prototype, "onmessage")!.set!
const customSections = WebAssembly.Module.customSections
const moduleImports = WebAssembly.Module.imports
const NativeTable = WebAssembly.Table
const NativeGlobal = WebAssembly.Global
const memoryBuffer = ownPropertyDescriptor(WebAssembly.Memory.prototype, "buffer")!.get!
const { ceil, max } = Math
const toNumber = Number
const asIntN = BigInt.asIntN

export interface GroupMemberHooks {
  checkActive(): void
  /** Fatal/revocation-only check (never parks for job stop); used in in-flight reply loops. */
  checkFatal?(): void
  /** Published immediately before entering a blocking native futex wait; returns false if a stop raced entry. */
  onWaitEnter?(): boolean | void
  /** Withdrawn first in finally before clearing WAIT_EPOCH and checking active/stop state. */
  onWaitExit?(): void
  /** Wakes every poller of this member's process directory after a watch is hit. */
  wake?(): void
}

/** The runtime_shm import namespace a member image links against. */
export interface GroupImports {
  group_grow(pages: number): number
  shm_create(len: number, align: number, out: number): number
  shm_attach(handle: number, out: number): number
  shm_detach(handle: number): number
  shm_pin(handle: number, out: number): number
  shm_route(pin: number, pid: number): number
  shm_route_group(pin: number): number
  shm_accept(pin: number, out: number): number
  shm_unpin(pin: number): number
  shm_publish(kind: number, primary: number, companion: number, meta: number, out: number): number
  shm_publication_open(token: number, kind: number, out: number): number
  shm_withdraw(token: number): number
  futex_wait32(addr: number, expected: number, ns: bigint): number
  futex_wait64(addr: number, expected: bigint, ns: bigint): number
  futex_wake(addr: number, count: number): number
  futex_watch(addr: number, expected: number, out: number): number
  futex_unwatch(id: number): number
  parallelism(): number
}

export interface GroupMember {
  readonly memory: WebAssembly.Memory
  /** The runtime_shm namespace. */
  readonly imports: Readonly<GroupImports>
  /** The runtime_shm namespace, keyed for Wasi namespaces. */
  readonly namespaces: WebAssembly.Imports
  /** Bindings for a PIE image, including the member-owned carved stack bounds. */
  bindings(module: WebAssembly.Module): {
    env: WebAssembly.ModuleImports
    "GOT.mem": WebAssembly.ModuleImports
  }
  /** Poll kind 7 readiness, or undefined for an unknown watch. */
  watchReady(id: number): boolean | undefined
  dispose(): void
}

interface Watch {
  readonly slot: number
  readonly addr: number
  readonly expected: number
  /** Registration sequence; the slot's pending word holds it until the first wake hit. */
  readonly tag: number
}

/**
 * Takes this incarnation's lifetime locks before any guest code runs and holds them until the
 * thread exits: requests queued on the owner's anchors, which are the owner's proof that the
 * agent stopped writing group memory, and the exit lock, whose release is the owner's hint to
 * check that proof (core/lifetime.ts, `LifetimeAnchors`). Then reports this agent's lock
 * client id on the private port, so the owner's proof ignores other clients' requests, and
 * resolves only once the owner acknowledged it. Without the id the owner counts every client's
 * queued requests, which a same-origin guest can keep on the anchors indefinitely. Posting alone
 * is not enough: Firefox routes a transferred port through its parent process, so the report can
 * arrive after the owner released an incarnation stopped right after it started, which drops
 * the report. An agent released before its acknowledgement never runs guest code.
 *
 * Refuses to run once the owner retired the incarnation. The owner closes it (WAIT_CLOSED)
 * before it checks the proof, and the lock manager has this agent's requests before the read
 * below, so either the read sees the close or the owner's snapshot sees the requests. The cells
 * are private to the owner and this worker, so no other script can reopen them. Also refuses,
 * with every request withdrawn, when the lock manager refused one of its anchor requests.
 *
 * The wait for the acknowledgement ends with the startup: it rejects with `signal`'s reason once
 * the startup is cancelled, and refuses once the owner closed the cells or revoked startup
 * (`STARTUP_REVOKED`, e.g. on a retained failed stop), read again after the acknowledgement so
 * one queued just before retirement or a failed stop starts nothing.
 */
export async function holdMemberLifetime(
  request: MemoryGroupMemberRequest,
  signal?: AbortSignal,
): Promise<void> {
  const reply = new Int32ArrayConstructor(request.reply)
  const revoked = () =>
    atomicsLoad(reply, WAIT_CLOSED) !== CellFlag.Clear ||
    atomicsLoad(reply, STARTUP_REVOKED) !== CellFlag.Clear
  const client = request.lifetime ? await holdLifetimeArm(request.lifetime, revoked) : undefined
  if (client === undefined && (request.lifetime || revoked())) throw retiredMember()
  if (client === undefined) return
  const report: GroupLifetimeMessage = { lifetime: client }
  const identified = acknowledged(request.port, revoked, signal)
  reflectApply(postPort, request.port, [report])
  await identified
  if (revoked()) throw retiredMember()
}

const retiredMember = () =>
  new ProcessError(GroupErrno.SRCH, "memory group member was already retired")

/** How often a member waiting for its acknowledgement reads its closed cell again. */
const CLOSED_POLL_MS = 50

function ackIdentified(event: MessageEvent<GroupLifetimeAck>): boolean {
  const data = messageEventData(event)
  return (
    typeof data === "object" &&
    data !== null &&
    ownPropertyDescriptor(data, "identified")?.value === true
  )
}

/**
 * Resolves once the owner acknowledges {@link GroupLifetimeMessage} with `identified: true`.
 * Rejects once `signal` aborts, the owner refuses startup (`identified: false`, e.g. on a
 * retained failed stop), or the owner closes the cells (including before closing its end of the
 * port), ending every owner-controlled shutdown without a wall-clock deadline.
 */
function acknowledged(
  port: MessagePort,
  closed: () => boolean,
  signal: AbortSignal | undefined,
): Promise<void> {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new PromiseConstructor<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  let poll: ReturnType<typeof scheduleTimeout> | undefined
  const end = () => {
    if (poll !== undefined) cancelTimeout(poll)
    poll = undefined
    if (signal) unlistenAbort(signal, aborted)
    reflectApply(setPortHandler, port, [null])
  }
  const fail = (error: unknown) => {
    end()
    reject(error)
  }
  const aborted = () => fail(abortSignalReason(signal!))
  const check = () => {
    if (closed()) return fail(retiredMember())
    poll = scheduleTimeout(check, CLOSED_POLL_MS)
  }
  if (signal && abortSignalAborted(signal)) {
    aborted()
    return promise
  }
  if (signal) listenAbort(signal, aborted)
  reflectApply(setPortHandler, port, [
    (event: MessageEvent<GroupLifetimeAck>) => {
      if (!ackIdentified(event)) return fail(retiredMember())
      end()
      resolve()
    },
  ])
  check()
  return promise
}

/** Worker side of one member incarnation. Owner state stays on the page; see group/state.ts. */
export function createGroupMember(
  request: MemoryGroupMemberRequest,
  hooks: GroupMemberHooks,
): GroupMember {
  const { memory, port } = request
  if (sharedArrayBufferByteLength(request.reply) !== MEMBER_CELL_BYTES)
    throw new TypeError("invalid memory group member cells")
  const reply = new Int32ArrayConstructor(request.reply)
  const table = new Int32ArrayConstructor(request.control)
  const watches = new Map<number, Watch>()
  let seq = 0
  let disposed = false
  let epoch = atomicsLoad(reply, WAIT_EPOCH)

  const buffer = (): SharedArrayBuffer => reflectApply(memoryBuffer, memory, [])
  const bytes = () => sharedArrayBufferByteLength(buffer())
  const words = () => new Int32ArrayConstructor(buffer())
  const checkFatal = hooks.checkFatal ?? hooks.checkActive
  const call = (op: number, a = 0, b = 0, c = 0, d = 0): number[] => {
    hooks.checkActive()
    if (disposed) return [-GroupErrno.BADF]
    const sent = (seq = (seq % 0x7fffffff) + 1)
    reflectApply(postPort, port, [{ seq: sent, op, args: [a >>> 0, b >>> 0, c >>> 0, d >>> 0] }])
    for (;;) {
      const current = atomicsLoad(reply, ReplyCell.Seq)
      if (current === sent) break
      atomicsWait(reply, ReplyCell.Seq, current, 50)
      checkFatal()
    }
    const out = [
      atomicsLoad(reply, ReplyCell.Status),
      atomicsLoad(reply, ReplyCell.R0),
      atomicsLoad(reply, ReplyCell.R1),
      atomicsLoad(reply, ReplyCell.R2),
      atomicsLoad(reply, ReplyCell.R3),
      atomicsLoad(reply, ReplyCell.R4),
      atomicsLoad(reply, ReplyCell.R5),
      atomicsLoad(reply, ReplyCell.R6),
    ]
    hooks.checkActive()
    return out
  }
  const inBounds = (addr: number, size: number) => addr % size === 0 && addr + size <= bytes()
  /** An aligned, in-bounds output span of `count` u32 words, checked before any mutation. */
  const span = (out: number, count: number): boolean =>
    (out >>> 0) % U32_BYTES === 0 && (out >>> 0) + count * U32_BYTES <= bytes()
  /** Writes values[from..from+count) as little-endian u32 at a span already checked. */
  const write = (out: number, values: readonly number[], from: number, count: number): void => {
    const data = new DataViewConstructor(buffer())
    for (let index = 0; index < count; index++)
      dataViewSetUint32(data, (out >>> 0) + index * U32_BYTES, values[from + index]! >>> 0, true)
  }
  /** Validates the output span first, so a bad pointer leaves owner state untouched. */
  const answer = (
    out: number,
    count: number,
    op: number,
    a: number,
    b = 0,
    c = 0,
    d = 0,
  ): number => {
    if (!span(out, count)) return -GroupErrno.INVAL
    const values = call(op, a, b, c, d)
    if (values[0]! < 0) return values[0]!
    write(out, values, 1, count)
    return 0
  }
  const chunk = (pages: number): number => call(GroupOp.GROW, pages)[0]!
  const timeout = (ns: bigint): number => (ns < 0n ? Infinity : toNumber(ns) / 1e6)
  const stopped = (): never => {
    checkFatal()
    throw new ProcessError(GroupErrno.SRCH, "memory group member stopped")
  }
  const wait = (addr: number, width: WaitWidth, expected: number | bigint, ns: bigint): number => {
    addr >>>= 0
    if (!inBounds(addr, width)) return -GroupErrno.INVAL
    let result = ""
    for (;;) {
      hooks.checkActive()
      atomicsStore(reply, WAIT_ADDR, addr)
      atomicsStore(reply, WAIT_WIDTH, width)
      atomicsStore(reply, WAIT_EPOCH, (epoch = (epoch + 1) | 0))
      let entered = true
      try {
        if (atomicsLoad(reply, WAIT_CLOSED) !== CellFlag.Clear) stopped()
        if (hooks.onWaitEnter?.() === false) entered = false
        else result = nativeWait(addr, width, expected, ns)
      } finally {
        hooks.onWaitExit?.()
        atomicsStore(reply, WAIT_EPOCH, (epoch = (epoch + 1) | 0))
      }
      if (entered) break
    }
    if (atomicsLoad(reply, WAIT_CLOSED) !== CellFlag.Clear) stopped()
    hooks.checkActive()
    if (result === "ok") return 0
    return result === "not-equal" ? 1 : 2
  }
  const nativeWait = (addr: number, width: WaitWidth, expected: number | bigint, ns: bigint) => {
    if (width === WAIT32_BYTES && typeof expected === "number")
      return atomicsWait(words(), addr / WAIT32_BYTES, expected | 0, timeout(ns))
    if (typeof expected !== "bigint" || width !== WAIT64_BYTES)
      throw new TypeError("invalid futex expected value")
    const cells = new BigInt64ArrayConstructor(buffer())
    return atomicsWait(
      cells as never,
      addr / WAIT64_BYTES,
      asIntN(64, expected) as never,
      timeout(ns),
    )
  }

  /** The oldest still-pending live watch on addr, or -1. A hit watch is never reselected. */
  const nextWatch = (addr: number): number => {
    let found = -1,
      lowest = Infinity
    for (let slot = 0; slot < request.watches; slot++) {
      const at = WATCH_HEADER_WORDS + slot * WATCH_SLOT_WORDS
      if (
        (atomicsLoad(table, at + WatchSlot.State) & WATCH_LIVE) === WATCH_FREE ||
        atomicsLoad(table, at + WatchSlot.Addr) !== addr
      )
        continue
      const pending = atomicsLoad(table, at + WatchSlot.Pending)
      if (pending === 0 || pending >= lowest) continue
      found = at
      lowest = pending
    }
    return found
  }
  /** Sync waiters first, then watchers in registration order; each hit is claimed once. */
  const wakeWatchers = (addr: number, budget: number): number => {
    let woken = 0
    while (woken < budget) {
      const at = nextWatch(addr)
      if (at < 0) break
      const pending = atomicsLoad(table, at + WatchSlot.Pending)
      // A concurrent waker or a re-registration changed the slot: select again.
      if (
        pending !== 0 &&
        atomicsCompareExchange(table, at + WatchSlot.Pending, pending, WATCH_NONE) === pending
      )
        woken++
    }
    if (woken) hooks.wake?.()
    return woken
  }

  const imports: Readonly<GroupImports> = Object.freeze({
    group_grow(pages: number): number {
      pages >>>= 0
      if (pages === 0) return -GroupErrno.INVAL
      // The owner reuses free ranges or grows exactly this many pages. No speculative
      // member lease: a one-page call must not acquire or retain unused backing.
      return chunk(pages)
    },
    shm_create(len: number, align: number, out: number): number {
      return answer(out, 2, GroupOp.CREATE, len, align)
    },
    shm_attach(handle: number, out: number): number {
      return answer(out, 1, GroupOp.ATTACH, handle)
    },
    shm_detach(handle: number): number {
      return call(GroupOp.DETACH, handle)[0]!
    },
    shm_pin(handle: number, out: number): number {
      return answer(out, 1, GroupOp.PIN, handle)
    },
    shm_route(pin: number, pid: number): number {
      return call(GroupOp.ROUTE, pin, pid)[0]!
    },
    shm_route_group(pin: number): number {
      return call(GroupOp.ROUTE_GROUP, pin)[0]!
    },
    shm_accept(pin: number, out: number): number {
      return answer(out, 3, GroupOp.ACCEPT, pin)
    },
    shm_unpin(pin: number): number {
      return call(GroupOp.UNPIN, pin)[0]!
    },
    shm_publish(
      kind: number,
      primary: number,
      companion: number,
      meta: number,
      out: number,
    ): number {
      return answer(out, 1, GroupOp.PUBLISH, kind, primary, companion, meta)
    },
    shm_publication_open(token: number, kind: number, out: number): number {
      return answer(out, 7, GroupOp.OPEN, token, kind)
    },
    shm_withdraw(token: number): number {
      return call(GroupOp.WITHDRAW, token)[0]!
    },
    futex_wait32(addr: number, expected: number, ns: bigint): number {
      return wait(addr, WAIT32_BYTES, expected, ns)
    },
    futex_wait64(addr: number, expected: bigint, ns: bigint): number {
      return wait(addr, WAIT64_BYTES, expected, ns)
    },
    futex_wake(addr: number, count: number): number {
      hooks.checkActive()
      addr >>>= 0
      count >>>= 0
      if (!inBounds(addr, WAIT32_BYTES)) return -GroupErrno.INVAL
      const woken = atomicsNotify(
        words(),
        addr / WAIT32_BYTES,
        count === 0xffffffff ? Infinity : count,
      )
      const remaining = count === 0xffffffff ? Infinity : count - woken
      return woken + (remaining > 0 ? wakeWatchers(addr, remaining) : 0)
    },
    futex_watch(addr: number, expected: number, out: number): number {
      hooks.checkActive()
      addr >>>= 0
      if (!inBounds(addr, WAIT32_BYTES) || !span(out, 1)) return -GroupErrno.INVAL
      const claim = (request.index + 1) << WATCH_OWNER_SHIFT
      for (let slot = 0; slot < request.watches; slot++) {
        const at = WATCH_HEADER_WORDS + slot * WATCH_SLOT_WORDS
        if (atomicsCompareExchange(table, at + WatchSlot.State, WATCH_FREE, claim) !== WATCH_FREE)
          continue
        // Nonzero, unique per registration: wakers claim a hit by swapping it to zero.
        const tag = (atomicsAdd(table, WATCH_SEQUENCE, 1) + 1) & 0x7fffffff || 1
        atomicsStore(table, at + WatchSlot.Addr, addr)
        atomicsStore(table, at + WatchSlot.Tag, tag)
        atomicsStore(table, at + WatchSlot.Pending, tag)
        atomicsStore(table, at + WatchSlot.State, claim | WATCH_LIVE)
        const id = slot + 1
        mapSet(watches, id, { slot, addr, expected: expected | 0, tag })
        write(out, [id], 0, 1)
        return 0
      }
      return -GroupErrno.AGAIN
    },
    futex_unwatch(id: number): number {
      hooks.checkActive()
      const watch = mapGet(watches, id >>> 0)
      if (!watch) return -GroupErrno.BADF
      mapDelete(watches, id >>> 0)
      const at = WATCH_HEADER_WORDS + watch.slot * WATCH_SLOT_WORDS
      atomicsStore(table, at + WatchSlot.Addr, WATCH_NONE)
      atomicsStore(table, at + WatchSlot.State, WATCH_FREE)
      return 0
    },
    parallelism(): number {
      return request.parallelism
    },
  })

  return {
    memory,
    imports,
    namespaces: { runtime_shm: imports },
    bindings: (module) => image(module),
    watchReady,
    dispose() {
      if (disposed) return
      disposed = true
      reflectApply(closePort, port, [])
    },
  }

  function image(module: WebAssembly.Module): {
    env: WebAssembly.ModuleImports
    "GOT.mem": WebAssembly.ModuleImports
  } {
    const sections = reflectApply(customSections, WebAssembly.Module, [module, "dylink.0"])
    if (sections.length !== 1)
      throw new TypeError("memory group image requires one dylink.0 section")
    const info = readDylinkMemoryInfo(new Uint8ArrayConstructor(sections[0]!))
    if (info.memoryAlignment > 16) throw new TypeError("member data alignment exceeds a page")
    const dataPages = max(1, ceil(info.memorySize / PAGE_BYTES))
    const stackPages = ceil(request.stackBytes / PAGE_BYTES)
    const data = chunk(dataPages)
    if (data < 0) throw new RangeError("memory group could not carve member data")
    const stack = chunk(stackPages)
    if (stack < 0) throw new RangeError("memory group could not carve member stack")
    // Slot 0 stays null so a zero function pointer never calls into the image.
    const alignment = 2 ** info.tableAlignment
    const tableBase = ceil(1 / alignment) * alignment
    const env: WebAssembly.ModuleImports = {
      memory,
      __indirect_function_table: new NativeTable({
        element: "anyfunc",
        initial: tableBase + info.tableSize,
      }),
      __memory_base: new NativeGlobal({ value: "i32", mutable: false }, data * PAGE_BYTES),
      __table_base: new NativeGlobal({ value: "i32", mutable: false }, tableBase),
      __stack_pointer: new NativeGlobal(
        { value: "i32", mutable: true },
        (stack + stackPages) * PAGE_BYTES,
      ),
    }
    const got: WebAssembly.ModuleImports = Object.create(null)
    const wanted = new Set(
      reflectApply(moduleImports, WebAssembly.Module, [module])
        .filter((entry) => entry.module === "env" || entry.module === "GOT.mem")
        .map((entry) => `${entry.module}.${entry.name}`),
    )
    for (const name of objectKeys(env)) if (!wanted.has(`env.${name}`)) delete env[name]
    const stackLow = stack * PAGE_BYTES
    const stackHigh = (stack + stackPages) * PAGE_BYTES
    if (wanted.has("GOT.mem.__stack_low"))
      got.__stack_low = new NativeGlobal({ value: "i32", mutable: true }, stackLow)
    if (wanted.has("GOT.mem.__stack_high"))
      got.__stack_high = new NativeGlobal({ value: "i32", mutable: true }, stackHigh)
    return { env, "GOT.mem": got }
  }

  function watchReady(id: number): boolean | undefined {
    const watch = mapGet(watches, id)
    if (!watch) return undefined
    const at = WATCH_HEADER_WORDS + watch.slot * WATCH_SLOT_WORDS
    if (atomicsLoad(table, at + WatchSlot.Pending) !== watch.tag) return true
    return atomicsLoad(words(), watch.addr / WAIT32_BYTES) !== watch.expected
  }
}
