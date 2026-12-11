import { fileURLToPath } from "node:url"
import { describe, expect, spyOn, test } from "bun:test"
import { createRuntimeTerminalCodec, hostPipeDestination } from "../browser/runtime-terminals.ts"
import { DescriptorTable } from "../core/descriptors.ts"
import { createNullDevice, createSyntheticFile } from "../core/devices.ts"
import { SyntheticFile, syntheticFileText } from "../core/synthetic-files.ts"
import {
  joinSpawnResources,
  markInlinePlainToken,
  requestNeedsAttachment,
  splitSpawnResources,
  type CommittedResource,
  type SpawnAttachment,
} from "../proc/owner/attachment.ts"
import { sharedSpawnBacking } from "../proc/owner/backing.ts"
import { OwnerDoorbell, type DoorbellStep } from "../proc/owner/doorbell.ts"
import { WakeTick } from "../proc/owner/wake.ts"
import {
  allocateOwnerRequestArea,
  OWNER_BODY_INITIAL_BYTES,
  OWNER_BODY_MAX_BYTES,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
  type OwnerRequestCopy,
} from "../proc/owner/lane.ts"
import {
  decodeOwnerRequest,
  decodeOwnerRequestFrame,
  encodeOwnerKillJob,
  encodeOwnerKillPid,
  encodeOwnerMemoryPages,
  encodeOwnerRequest,
  KNOWN_RIGHTS,
  OwnerRequestKind,
  REQUEST_VERSION,
  type OwnerRequestBody,
} from "../proc/owner/request-codec.ts"
import { ProcessErrno } from "../proc/types.ts"
import { replaceNativeProperty } from "./fixtures/native-property.ts"

/** Outcome caps, not timings: a hang fails the test instead of the suite. */
const HANG_MS = 10_000

function body(overrides: Partial<OwnerRequestBody> = {}): OwnerRequestBody {
  return {
    executable: "/bin/sh",
    argv: ["sh", "-c", "echo é"],
    env: { HOME: "/home", PATH: "/bin" },
    cwd: "/",
    job: 0,
    fds: [{ child: 1, parent: 4 }],
    bindings: [{ fd: 1, reference: 0, rightsBase: KNOWN_RIGHTS, rightsInheriting: 0n }],
    resources: [{ kind: "vfs", resource: "file", kernelFd: 9 }],
    launchData: false,
    ...overrides,
  }
}

function errno(run: () => unknown): number | undefined {
  try {
    run()
  } catch (error) {
    return (error as { errno?: number }).errno
  }
  return undefined
}

function area() {
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const shared = allocateOwnerRequestArea()
  return {
    doorbell,
    shared,
    guest: new OwnerRequestLane(shared, doorbell),
    owner: new OwnerLaneView(shared),
  }
}

function deferred() {
  return Promise.withResolvers<void>()
}

describe("owner request codec", () => {
  test("round-trips every field, including optional ones and a tty binding", () => {
    const request = body({
      processKind: "thread",
      jobLifetime: "caller-fatal",
      cgroup: "/jobs/a",
      worker: { resourceLimits: { maxOld: 64 }, name: "w", flags: [true, null, -0, 1.5] },
      bindings: [
        { fd: 0, reference: 1, rightsBase: 2n, rightsInheriting: 4n, preopen: "/tmp" },
        { fd: 1, reference: 0, rightsBase: KNOWN_RIGHTS, rightsInheriting: KNOWN_RIGHTS },
      ],
      resources: [
        { kind: "pipe", pipeId: "id-1", mode: "write", slot: 3, incarnation: 7 },
        { kind: "tty", slot: 2, generation: 5, endpointId: 42, role: "slave" },
        { kind: "vfs", resource: "directory", kernelFd: 0x7fff_ffff },
        { kind: "synthetic-file", file: "machine-id", fdflags: 4 },
        { kind: "plain", token: { kind: "terminal", fd: 1, name: null } },
        { kind: "socket", kernelFd: 6 },
        { kind: "endpoint", kernelFd: 5, slotIncarnation: 3 },
      ],
      launchData: true,
    })
    expect(decodeOwnerRequest(encodeOwnerRequest(request))).toEqual(request)
  })

  test("round-trips stageActions and stagePreopens (including explicit rights: 0n) and rejects malformed shapes", () => {
    const request = body({
      stageActions: [
        {
          kind: "open",
          targetFd: 1,
          path: "/out.txt",
          options: { access: "write", create: true, truncate: true, mode: 0o640 },
          cloexec: false,
          nonBlock: true,
          rights: 0n,
        },
        {
          kind: "open",
          targetFd: 2,
          path: "/err.txt",
          options: { access: "readwrite", append: true },
          cloexec: true,
          nonBlock: false,
        },
        { kind: "close", fd: 3 },
        { kind: "dup2", oldFd: 1, newFd: 4 },
        { kind: "chdir", path: "/work" },
        { kind: "fchdir", fd: 5 },
        { kind: "closefrom", lowFd: 6 },
      ],
      stagePreopens: [
        { path: "/", minFd: 3 },
        { path: "/ro", minFd: 7, rights: 0n },
        { path: "/rw", rights: 0x1ffn },
      ],
    })
    const encoded = encodeOwnerRequest(request)
    const decoded = decodeOwnerRequest(encoded)
    expect(decoded).toEqual(request)
    expect(decoded.stageActions?.[0]).toHaveProperty("rights", 0n)
    expect(decoded.stageActions?.[1]).not.toHaveProperty("rights")
    expect(decoded.stagePreopens?.[1]).toHaveProperty("rights", 0n)
    expect(decoded.stagePreopens?.[0]).not.toHaveProperty("rights")

    for (let len = encoded.byteLength - 1; len >= encoded.byteLength - 12; len--) {
      expect(errno(() => decodeOwnerRequest(encoded.slice(0, len)))).toBe(ProcessErrno.INVAL)
    }

    const badRequests: Partial<OwnerRequestBody>[] = [
      { stageActions: "not-array" as never },
      { stagePreopens: {} as never },
      { stageActions: [{ kind: "bogus" } as never] },
      { stageActions: [{ kind: "close", fd: -1 }] },
      { stageActions: [{ kind: "dup2", oldFd: 1, newFd: 1.5 }] },
      {
        stageActions: [
          {
            kind: "open",
            targetFd: 1,
            path: "/x",
            options: { access: "invalid" as never },
            cloexec: false,
            nonBlock: false,
          },
        ],
      },
      {
        stageActions: [
          {
            kind: "open",
            targetFd: 1,
            path: "/x",
            options: { access: "read" },
            cloexec: false,
            nonBlock: false,
            rights: -1n,
          },
        ],
      },
      { stagePreopens: [{ path: "/bad", minFd: -1 }] },
      { stagePreopens: [{ path: "/bad", rights: 1n << 64n }] },
    ]
    for (const bad of badRequests) {
      expect(errno(() => encodeOwnerRequest(body(bad)))).toBe(ProcessErrno.INVAL)
    }
  })

  test("joinSpawnResources joins trailing vfs-staged entries with and without a launch attachment", () => {
    const unusedBind = () => ({}) as never
    const noAttach: CommittedResource[] = [
      { kind: "plain", token: { kind: "terminal", fd: 0 } },
      { kind: "vfs-staged", resource: "directory", kernelFd: 3 },
    ]
    expect(joinSpawnResources(noAttach, undefined, unusedBind)).toEqual([
      { kind: "terminal", fd: 0 },
      { kind: "filesystem", resource: "directory", kernelFd: 3 },
    ])

    // An endpoint travels as its slot, committed or staged, and takes no attachment entry.
    const endpoints: CommittedResource[] = [
      { kind: "endpoint", kernelFd: 2 },
      { kind: "vfs-staged", resource: "endpoint", kernelFd: 5 },
    ]
    expect(joinSpawnResources(endpoints, undefined, unusedBind)).toEqual([
      { kind: "endpoint", kernelFd: 2 },
      { kind: "endpoint", kernelFd: 5 },
    ])

    const withAttach: CommittedResource[] = [
      { kind: "vfs", resource: "file", kernelFd: 0 },
      { kind: "vfs-staged", resource: "directory", kernelFd: 4 },
    ]
    const attachment: SpawnAttachment = { entries: [{ kind: "vfs", fdflags: 2 }] }
    expect(joinSpawnResources(withAttach, attachment, unusedBind)).toEqual([
      { kind: "filesystem", resource: "file", kernelFd: 0, fdflags: 2 },
      { kind: "filesystem", resource: "directory", kernelFd: 4 },
    ])

    expect(
      errno(() =>
        joinSpawnResources(withAttach, { entries: [{ kind: "vfs" }, { kind: "vfs" }] }, unusedBind),
      ),
    ).toBe(ProcessErrno.INVAL)
  })

  test("an environment variable named __proto__ survives as an own property", () => {
    // A computed `__proto__` key defines an own property instead of setting the prototype.
    const env: Record<string, string> = { A: "1", ["__proto__"]: "x" }
    const decoded = decodeOwnerRequest(encodeOwnerRequest(body({ env })))
    expect(Object.hasOwn(decoded.env, "__proto__")).toBe(true)
    expect(decoded.env["__proto__"]).toBe("x")
    expect(Object.getPrototypeOf(decoded.env)).toBe(Object.prototype)
  })

  test("worker values beyond plain data fail EINVAL", () => {
    const shapes: unknown[] = [
      new SharedArrayBuffer(4),
      new Map(),
      new Set(),
      new Date(0),
      new Uint8Array(1),
      { big: 1n },
      { fn: () => 0 },
      { nested: new Map() },
    ]
    for (const worker of shapes)
      expect(errno(() => encodeOwnerRequest(body({ worker: worker as never })))).toBe(
        ProcessErrno.INVAL,
      )
  })

  test("a lone surrogate is refused at encode, ill-formed UTF-8 at decode", () => {
    expect(errno(() => encodeOwnerRequest(body({ argv: ["\ud800"] })))).toBe(ProcessErrno.INVAL)
    const bytes = encodeOwnerRequest(body({ executable: "ab" }))
    // The executable's bytes follow the 2-byte frame header, the flags word and its length.
    bytes[10] = 0xff
    expect(errno(() => decodeOwnerRequest(bytes))).toBe(ProcessErrno.INVAL)
  })

  test("unknown rights bits are refused in both directions", () => {
    const unknown = KNOWN_RIGHTS + 1n
    const bad = body({
      bindings: [{ fd: 1, reference: 0, rightsBase: unknown, rightsInheriting: 0n }],
    })
    expect(errno(() => encodeOwnerRequest(bad))).toBe(ProcessErrno.INVAL)
    const bytes = encodeOwnerRequest(body())
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    // The resource list (count, vfs tag, kind, fd, slotIncarnation) follows the last binding's rights.
    const offset = bytes.byteLength - 4 - 1 - 1 - 8 - 4 - 16
    view.setBigUint64(offset, 1n << 40n, true)
    expect(errno(() => decodeOwnerRequest(bytes))).toBe(ProcessErrno.INVAL)
  })

  test("frame header carries REQUEST_VERSION and OwnerRequestKind for SPAWN, KILL_PID, and KILL_JOB", () => {
    expect(REQUEST_VERSION).toBe(1)
    expect(Object.isFrozen(OwnerRequestKind)).toBe(true)
    expect(Object.keys(OwnerRequestKind)).toEqual([
      "SPAWN",
      "KILL_PID",
      "KILL_JOB",
      "SETPGID",
      "SETSID",
      "KILL_GROUP",
      "TTY_OPENPT",
      "TTY_OPEN_PEER",
      "TTY_READ",
      "TTY_WRITE",
      "TTY_IOCTL",
      "TTY_CLOSE",
      "TTY_OPEN_SLAVE",
      "TTY_OPEN_CTTY",
      "TTY_DESCRIBE",
      "FORK_RESERVE",
      "FORK_CANCEL",
      "FORK_EXEC",
      "FORK_EXIT",
      "SIGNAL_DISPOSITION",
      "SIGNAL_MASK",
      "DEFAULT_STOP",
      "START_STATUS",
      "RELEASE_START_STATUS",
      "MEMORY_PAGES",
      "ITIMER_GET",
      "ITIMER_SET",
      "TIMER_CREATE",
      "TIMER_SETTIME",
      "TIMER_GETTIME",
      "TIMER_GETOVERRUN",
      "TIMER_DELETE",
      "CLAIM_TIMER_SIGNAL",
    ])

    const spawnBytes = encodeOwnerRequest(body())
    expect(spawnBytes[0]).toBe(REQUEST_VERSION)
    expect(spawnBytes[1]).toBe(OwnerRequestKind.SPAWN)
    expect(decodeOwnerRequestFrame(spawnBytes)).toEqual({
      kind: OwnerRequestKind.SPAWN,
      body: body(),
    })

    const killPidBytes = encodeOwnerKillPid(42, 15)
    expect(killPidBytes[0]).toBe(REQUEST_VERSION)
    expect(killPidBytes[1]).toBe(OwnerRequestKind.KILL_PID)
    expect(decodeOwnerRequestFrame(killPidBytes)).toEqual({
      kind: OwnerRequestKind.KILL_PID,
      pid: 42,
      signal: 15,
    })
    expect(errno(() => decodeOwnerRequest(killPidBytes))).toBe(ProcessErrno.INVAL)

    const killJobBytes = encodeOwnerKillJob(7, 9)
    expect(killJobBytes[0]).toBe(REQUEST_VERSION)
    expect(killJobBytes[1]).toBe(OwnerRequestKind.KILL_JOB)
    expect(decodeOwnerRequestFrame(killJobBytes)).toEqual({
      kind: OwnerRequestKind.KILL_JOB,
      job: 7,
      signal: 9,
    })

    // Unknown version or unknown kind is refused.
    const badVersion = killPidBytes.slice()
    badVersion[0] = REQUEST_VERSION + 1
    expect(errno(() => decodeOwnerRequestFrame(badVersion))).toBe(ProcessErrno.INVAL)

    const badKind = killPidBytes.slice()
    badKind[1] = 99
    expect(errno(() => decodeOwnerRequestFrame(badKind))).toBe(ProcessErrno.INVAL)

    // Truncated or trailing bytes on kill frames are refused.
    expect(errno(() => decodeOwnerRequestFrame(killPidBytes.slice(0, -1)))).toBe(ProcessErrno.INVAL)
    const trailing = new Uint8Array(killJobBytes.byteLength + 1)
    trailing.set(killJobBytes)
    expect(errno(() => decodeOwnerRequestFrame(trailing))).toBe(ProcessErrno.INVAL)
  })

  test("memory reports carry one bounded wasm32 page count", () => {
    const frame = encodeOwnerMemoryPages(65536)
    expect(decodeOwnerRequestFrame(frame)).toEqual({
      kind: OwnerRequestKind.MEMORY_PAGES,
      pages: 65536,
    })
    expect(errno(() => decodeOwnerRequestFrame(frame.slice(0, -1)))).toBe(ProcessErrno.INVAL)
    expect(errno(() => decodeOwnerRequestFrame(encodeOwnerMemoryPages(65537)))).toBe(
      ProcessErrno.INVAL,
    )
  })

  test("malformed counts, truncation and trailing bytes are EINVAL", () => {
    const bytes = encodeOwnerRequest(body())
    for (let length = 0; length < bytes.byteLength; length++)
      expect(errno(() => decodeOwnerRequest(bytes.slice(0, length)))).toBe(ProcessErrno.INVAL)
    const trailing = new Uint8Array(bytes.byteLength + 1)
    trailing.set(bytes)
    expect(errno(() => decodeOwnerRequest(trailing))).toBe(ProcessErrno.INVAL)
    const huge = bytes.slice()
    // argv's count follows the 2-byte frame header, the flags word and the executable string.
    new DataView(huge.buffer).setUint32(2 + 4 + 4 + 7, 0xffff_ffff, true)
    expect(errno(() => decodeOwnerRequest(huge))).toBe(ProcessErrno.INVAL)
  })

  test("truncating signalMask, signalDefault, or searchPath and setting unknown binding or request flag bits fail EINVAL", () => {
    // 1. Truncate each byte of trailing signalMask (8 bytes) when signalDefault is omitted.
    const maskOnly = encodeOwnerRequest(
      body({ exactDescriptors: true, fds: [], signalMask: 0x0102_0304_0506_0708n }),
    )
    expect(decodeOwnerRequest(maskOnly).signalMask).toBe(0x0102_0304_0506_0708n)
    for (let drop = 1; drop <= 8; drop++) {
      expect(errno(() => decodeOwnerRequest(maskOnly.slice(0, maskOnly.byteLength - drop)))).toBe(
        ProcessErrno.INVAL,
      )
    }

    // 2. Truncate each byte of trailing signalDefault (8 bytes) when both masks are set.
    const bothMasks = encodeOwnerRequest(
      body({
        exactDescriptors: true,
        fds: [],
        signalMask: 0x1122_3344_5566_7788n,
        signalDefault: 0x99aa_bbcc_ddee_ff00n,
      }),
    )
    const decodedBoth = decodeOwnerRequest(bothMasks)
    expect(decodedBoth.signalMask).toBe(0x1122_3344_5566_7788n)
    expect(decodedBoth.signalDefault).toBe(0x99aa_bbcc_ddee_ff00n)
    for (let drop = 1; drop <= 8; drop++) {
      expect(errno(() => decodeOwnerRequest(bothMasks.slice(0, bothMasks.byteLength - drop)))).toBe(
        ProcessErrno.INVAL,
      )
    }

    // 3. Round-trip and truncate trailing searchPath.
    const withSearch = encodeOwnerRequest(
      body({
        exactDescriptors: true,
        fds: [],
        executable: "tool",
        searchPath: "relbin:/usr/bin:",
      }),
    )
    expect(decodeOwnerRequest(withSearch).searchPath).toBe("relbin:/usr/bin:")
    for (let drop = 1; drop <= 6; drop++) {
      expect(
        errno(() => decodeOwnerRequest(withSearch.slice(0, withSearch.byteLength - drop))),
      ).toBe(ProcessErrno.INVAL)
    }

    // 4. Unknown bits in the expanded binding flags word fail EINVAL.
    const withCloexec = encodeOwnerRequest(
      body({
        exactDescriptors: true,
        fds: [],
        bindings: [
          {
            fd: 3,
            reference: 0,
            rightsBase: KNOWN_RIGHTS,
            rightsInheriting: KNOWN_RIGHTS,
            preopen: "/",
            cloexec: true,
          },
        ],
      }),
    )
    // Resource list: count (4), vfs tag (1), kind (1), kernelFd (8), slotIncarnation (4).
    const bindingCountOffset =
      withCloexec.byteLength - (4 + 1 + 1 + 8 + 4) - (4 + 4 + 4 + 16 + 5) - 4
    const bindingFlagsOffset = bindingCountOffset + 4
    const checkView = new DataView(
      withCloexec.buffer,
      withCloexec.byteOffset,
      withCloexec.byteLength,
    )
    expect(checkView.getUint32(bindingCountOffset, true)).toBe(1)
    expect(checkView.getUint32(bindingFlagsOffset, true)).toBe(3) // FLAG_PREOPEN | FLAG_CLOEXEC
    for (const badBit of [4, 0x100, 0x8000_0000]) {
      const mutated = withCloexec.slice()
      new DataView(mutated.buffer).setUint32(bindingFlagsOffset, 3 | badBit, true)
      expect(errno(() => decodeOwnerRequest(mutated))).toBe(ProcessErrno.INVAL)
    }

    // 5. Unknown bit in the top-level request flags word fails EINVAL.
    const badTopFlags = withCloexec.slice()
    const topView = new DataView(badTopFlags.buffer)
    topView.setUint32(2, topView.getUint32(2, true) | 8192, true)
    expect(errno(() => decodeOwnerRequest(badTopFlags))).toBe(ProcessErrno.INVAL)
  })

  test("a number that does not fit its field is refused, never wrapped", () => {
    for (const fds of [[7], [{ child: 1.5, parent: 0 }], [{ child: 2 ** 31, parent: 0 }]])
      expect(errno(() => encodeOwnerRequest(body({ fds: fds as never })))).toBe(ProcessErrno.INVAL)
    expect(
      errno(() =>
        encodeOwnerRequest(body({ resources: [{ kind: "vfs", resource: "file", kernelFd: -1 }] })),
      ),
    ).toBe(ProcessErrno.INVAL)
    expect(encodeOwnerRequest(body({ fds: [{ child: -1, parent: 0x7fff_ffff }] }))).toBeDefined()
  })

  test("a body over 128 KiB fails E2BIG; one at the limit encodes", () => {
    const base = encodeOwnerRequest(body({ argv: [""] })).byteLength
    const exact = encodeOwnerRequest(body({ argv: ["x".repeat(OWNER_BODY_MAX_BYTES - base)] }))
    expect(exact.byteLength).toBe(OWNER_BODY_MAX_BYTES)
    expect(
      errno(() =>
        encodeOwnerRequest(body({ argv: ["x".repeat(OWNER_BODY_MAX_BYTES - base + 1)] })),
      ),
    ).toBe(ProcessErrno.TOOBIG)
  })

  test("scalar writes crossing or landing on the 1024-byte writer capacity round-trip", () => {
    // u8: processKind lands right on offset 1024 (4 flags + 4 execLen + 1016 exec).
    const u8Case = body({ executable: "x".repeat(1016), processKind: "thread" })
    expect(decodeOwnerRequest(encodeOwnerRequest(u8Case))).toEqual(u8Case)

    // u32: argv.length starts at offsets 1021..1024 (crossing and landing on 1024).
    for (let execLen = 1013; execLen <= 1016; execLen++) {
      const u32Case = body({ executable: "x".repeat(execLen), argv: ["a", "b"] })
      expect(decodeOwnerRequest(encodeOwnerRequest(u32Case))).toEqual(u32Case)
    }

    // i32: job starts at offsets 1021..1024 (4 + 4 + execLen + 4 + 4 + 5 = 21 + execLen).
    for (let execLen = 1000; execLen <= 1003; execLen++) {
      const i32Case = body({ executable: "x".repeat(execLen), argv: [], env: {}, job: -1 })
      expect(decodeOwnerRequest(encodeOwnerRequest(i32Case))).toEqual(i32Case)
    }

    // u64: rightsBase starts at offsets 1017..1024 (45 + execLen).
    for (let execLen = 972; execLen <= 979; execLen++) {
      const u64Case = body({
        executable: "x".repeat(execLen),
        argv: [],
        env: {},
        fds: [],
        bindings: [{ fd: 1, reference: 0, rightsBase: KNOWN_RIGHTS, rightsInheriting: 7n }],
      })
      expect(decodeOwnerRequest(encodeOwnerRequest(u64Case))).toEqual(u64Case)
    }

    // f64: vfs kernelFd starts at offsets 1017..1024 (67 + execLen).
    for (let execLen = 950; execLen <= 957; execLen++) {
      const f64Case = body({
        executable: "x".repeat(execLen),
        argv: [],
        env: {},
        fds: [],
        resources: [{ kind: "vfs", resource: "file", kernelFd: 0x1_2345_6789 }],
      })
      expect(decodeOwnerRequest(encodeOwnerRequest(f64Case))).toEqual(f64Case)
    }
  })

  test("decodes a frame carried at a non-zero Uint8Array byteOffset", () => {
    const request = body({
      processKind: "thread",
      jobLifetime: "caller-fatal",
      cgroup: "/jobs/offset",
      worker: { flag: true, count: 42.5, label: "ok" },
      resources: [{ kind: "plain", token: { kind: "terminal", fd: 1 } }],
    })
    const encoded = encodeOwnerRequest(request)
    const padded = new Uint8Array(9 + encoded.byteLength + 7).fill(0xff)
    padded.set(encoded, 9)
    expect(decodeOwnerRequest(padded.subarray(9, 9 + encoded.byteLength))).toEqual(request)
  })

  test("inline scalars and unaliased built-in plain tokens round-trip without an attachment", () => {
    const descriptors = new DescriptorTable()
    const terminal = {
      kind: "terminal" as const,
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    }
    const pipeSink = hostPipeDestination(2, {
      kind: "pipe" as const,
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    })
    descriptors.openAt(1, terminal, 64n, 0n)
    descriptors.openAt(2, pipeSink, 64n, 0n)
    descriptors.openAt(3, createNullDevice(0), 64n, 0n)
    const codec = createRuntimeTerminalCodec({
      descriptors,
      fallback: {
        export: () => {
          throw new Error("unexpected fallback export")
        },
        import: () => {
          throw new Error("unexpected fallback import")
        },
        discard: () => {},
      },
    })
    const terminalToken = codec.export(descriptors.get(1)!, 1)
    const pipeTerminalToken = codec.export(descriptors.get(2)!, 1)
    const nullToken = codec.export(descriptors.get(3)!, 1)
    const tokens: unknown[] = [
      true,
      false,
      null,
      undefined,
      42,
      -0,
      "tty",
      terminalToken,
      pipeTerminalToken,
      nullToken,
    ]
    for (const token of tokens) {
      const split = splitSpawnResources([token], undefined)
      expect(split.attachment).toBeUndefined()
      expect(requestNeedsAttachment(split)).toBe(false)
      const encoded = encodeOwnerRequest(body({ resources: split.resources }))
      const decoded = decodeOwnerRequest(encoded)
      expect(decoded.resources).toEqual([{ kind: "plain", token }])
      const joined = joinSpawnResources(
        decoded.resources as CommittedResource[],
        split.attachment,
        () => {
          throw new Error("no pipe bind expected")
        },
      )
      expect(joined).toEqual([token])
    }
    descriptors.dispose()
  })

  test("many synthetic file descriptions travel as table entries, not their text", () => {
    const count = 132
    const services = syntheticFileText(SyntheticFile.SERVICES, undefined)!
    const descriptors = new DescriptorTable()
    const codec = createRuntimeTerminalCodec({
      fallback: {
        export: () => {
          throw new Error("unexpected fallback export")
        },
        import: () => {
          throw new Error("unexpected fallback import")
        },
        discard: () => {},
      },
    })
    const tokens: unknown[] = []
    const bindings: OwnerRequestBody["bindings"] = []
    for (let index = 0; index < count; index++) {
      descriptors.openAt(3 + index, createSyntheticFile(SyntheticFile.SERVICES, services), 64n, 0n)
      tokens.push(codec.export(descriptors.get(3 + index)!, 1))
      bindings.push({ fd: 3 + index, reference: index, rightsBase: 64n, rightsInheriting: 0n })
    }
    const split = splitSpawnResources(tokens, undefined)
    const request = body({ argv: ["c"], env: {}, fds: [], bindings, resources: split.resources })
    const decoded = decodeOwnerRequest(encodeOwnerRequest(request))
    expect(decoded.resources).toHaveLength(count)
    expect(decoded.resources[0]).toEqual({ kind: "synthetic-file", file: "services", fdflags: 0 })
    descriptors.dispose()
  })

  test("structured, sparse, and shared-reference plain tokens preserve clone semantics via attachment", () => {
    const roundTrip = (tokens: unknown[], data?: Record<string, unknown>) => {
      const split = splitSpawnResources(tokens, data)
      expect(requestNeedsAttachment(split)).toBe(true)
      expect(split.attachment).toBeDefined()
      const encoded = encodeOwnerRequest(
        body({ resources: split.resources, launchData: split.launchData }),
      )
      const decoded = decodeOwnerRequest(encoded)
      expect(decoded.resources).toEqual(tokens.map(() => ({ kind: "plain-attached" })))
      const clonedAttachment = structuredClone(split.attachment)
      const joined = joinSpawnResources(
        decoded.resources as CommittedResource[],
        clonedAttachment,
        () => {
          throw new Error("no pipe bind expected")
        },
      )
      return { joined, clonedAttachment }
    }

    const sparse: unknown[] = []
    sparse[1] = "b"
    Object.assign(sparse, { label: "x" })
    const sparseArrived = roundTrip([sparse]).joined[0] as unknown[] & { label?: string }
    expect(sparseArrived.length).toBe(2)
    expect(0 in sparseArrived).toBe(false)
    expect(Object.keys(sparseArrived)).toEqual(["1", "label"])
    expect(sparseArrived[1]).toBe("b")
    expect(sparseArrived.label).toBe("x")

    const cell = { n: 1 }
    const shared = { read: cell, write: cell }
    const sharedArrived = roundTrip([shared]).joined[0] as { read: unknown; write: unknown }
    expect(sharedArrived.read).toBe(sharedArrived.write)
    expect(sharedArrived.read).toEqual(cell)

    const tty = markInlinePlainToken({ kind: "web-terminal", target: 1 })
    const repeated = roundTrip([tty, tty]).joined
    expect(repeated[0]).toBe(repeated[1])
    expect(repeated[0]).toEqual(tty)

    // A nested reference to a built-in token inside an opaque token preserves identity.
    const nested = roundTrip([tty, { ref: tty }]).joined
    expect((nested[1] as { ref: unknown }).ref).toBe(nested[0])

    const withData = roundTrip([tty], { ref: tty })
    expect(withData.joined[0]).toBe(withData.clonedAttachment?.data?.ref)

    // Custom objects with matching built-in fields (including a re-prototyped Date) stay attached.
    const spoofedDate = new Date(123)
    Object.setPrototypeOf(spoofedDate, Object.prototype)
    Object.assign(spoofedDate, { kind: "null-device", fdflags: 0 })
    const arrivedDate = roundTrip([spoofedDate]).joined[0]
    expect(arrivedDate).toBeInstanceOf(Date)
    expect((arrivedDate as Date).getTime()).toBe(123)

    // Dispatch never invokes an opaque token's own `kind` getter before structured clone.
    let kindReads = 0
    const getterToken = {
      get kind() {
        return ++kindReads
      },
    }
    expect(roundTrip([getterToken]).joined[0]).toEqual({ kind: 1 })
    expect(kindReads).toBe(1)

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      kind: "null-device",
      fdflags: 0,
    })
    const arbitrary = { kind: "terminal", fd: 1 }
    expect(roundTrip([nullProto]).joined[0]).toEqual(nullProto)
    expect(roundTrip([arbitrary]).joined[0]).toEqual(arbitrary)
  })

  test("built-in plain token classification ignores inherited descriptor get and set fields", () => {
    const tty = markInlinePlainToken({ kind: "web-terminal", target: 1 })
    let canaryReads = 0
    const canary = {
      get() {
        canaryReads++
        return undefined
      },
    }
    const restoreGet = replaceNativeProperty(Object.prototype, "get", canary)
    const restoreSet = replaceNativeProperty(Object.prototype, "set", canary)
    try {
      const split = splitSpawnResources([tty], undefined)
      expect(requestNeedsAttachment(split)).toBe(false)
      expect(canaryReads).toBe(0)
    } finally {
      restoreGet()
      restoreSet()
    }
  })

  test("opaque cloneable descriptor tokens travel through the launch attachment", () => {
    const bytesToken = new Uint8Array([7])
    const sharedCell = new SharedArrayBuffer(8)
    const structuredToken = {
      kind: "custom-device",
      data: new Uint8Array([1, 2, 3]),
      cell: sharedCell,
      created: new Date(1_700_000_000_000),
      meta: new Map([["mode", 0o600]]),
    }
    for (const token of [bytesToken, structuredToken] as const) {
      const split = splitSpawnResources([token], undefined)
      expect(requestNeedsAttachment(split)).toBe(true)
      expect(split.attachment).toBeDefined()
      const encoded = encodeOwnerRequest(body({ resources: split.resources }))
      const decoded = decodeOwnerRequest(encoded)
      expect(decoded.resources).toEqual([{ kind: "plain-attached" }])
      const clonedAttachment = structuredClone(split.attachment)
      const joined = joinSpawnResources(
        decoded.resources as CommittedResource[],
        clonedAttachment,
        () => {
          throw new Error("no pipe bind expected")
        },
      )
      expect(joined).toEqual([token])
    }
    const withShared = splitSpawnResources([structuredToken], undefined)
    expect(sharedSpawnBacking(withShared.attachment).has(sharedCell)).toBe(true)
  })
})

describe("owner request area", () => {
  test("publish writes the body, rings once, and the owner copies it once", () => {
    const { doorbell, guest, owner } = area()
    const bytes = encodeOwnerRequest(body())
    const id = guest.publish(bytes)
    expect(Atomics.load(new Int32Array(doorbell), 0)).toBe(1)
    const copy = owner.claim() as Extract<OwnerRequestCopy, { body: Uint8Array }>
    expect(copy.id).toBe(id)
    expect(decodeOwnerRequest(copy.body)).toEqual(body())
    // The copy is the owner's: a later rewrite of the region does not reach it.
    expect(copy.body.buffer).not.toBeInstanceOf(SharedArrayBuffer)
    expect(owner.claim()).toBeUndefined()
    owner.complete(id, 42)
    expect(guest.result(id)).toBe(42)
  })

  test("an exact-limit body grows the region; an oversize one writes nothing", () => {
    const { shared, guest, owner } = area()
    expect(shared.body.byteLength).toBe(OWNER_BODY_INITIAL_BYTES)
    const exact = new Uint8Array(OWNER_BODY_MAX_BYTES).fill(7)
    const id = guest.publish(exact)
    expect(shared.body.byteLength).toBe(OWNER_BODY_MAX_BYTES)
    const copy = owner.claim() as Extract<OwnerRequestCopy, { body: Uint8Array }>
    expect(copy.body.byteLength).toBe(OWNER_BODY_MAX_BYTES)
    owner.complete(id, 0)
    const before = new Uint8Array(shared.lane).slice()
    expect(errno(() => guest.publish(new Uint8Array(OWNER_BODY_MAX_BYTES + 1)))).toBe(
      ProcessErrno.TOOBIG,
    )
    expect(Array.from(new Uint8Array(shared.lane))).toEqual(Array.from(before))
  })

  test("a declared length larger than the region is refused before any decode", () => {
    const { shared, guest, owner } = area()
    const id = guest.publish(new Uint8Array(16))
    // A racing or buggy writer rewrites the length past the region's full valid prefix.
    new Int32Array(shared.lane)[5] = shared.body.byteLength + 1
    expect(owner.claim()).toEqual({ id, errno: ProcessErrno.INVAL })
    owner.complete(id, -ProcessErrno.INVAL)
    // The next request on the same lane succeeds.
    const next = guest.publish(encodeOwnerRequest(body()))
    const copy = owner.claim() as Extract<OwnerRequestCopy, { body: Uint8Array }>
    expect(copy.id).toBe(next)
    expect(decodeOwnerRequest(copy.body)).toEqual(body())
  })

  test("a cancel that wins leaves nothing to claim; a late cancel loses to the claim", () => {
    const { guest, owner } = area()
    const first = guest.publish(new Uint8Array(1))
    expect(guest.cancel(first)).toBe(true)
    expect(owner.claim()).toBeUndefined()
    const second = guest.publish(new Uint8Array(1))
    expect(second).toBe(first + 1)
    expect(owner.claim()?.id).toBe(second)
    // A cancel of the next id races the claim of this one and loses.
    expect(guest.cancel(second)).toBe(false)
    owner.complete(second, 5)
    expect(guest.result(second)).toBe(5)
  })

  test("the attachment is posted before the marker and the marker before publication", () => {
    const { guest, owner } = area()
    const order: string[] = []
    const id = guest.publish(new Uint8Array(1), (posted) => {
      order.push(`attach ${posted}`)
      expect(owner.attached()).toBe(0)
      expect(owner.pending()).toBeUndefined()
    })
    expect(order).toEqual([`attach ${id}`])
    expect(owner.attached()).toBe(id)
    guest.announce()
    guest.announce()
    expect(owner.announced()).toBe(2)
  })
})

describe("owner doorbell", () => {
  function harness(recheckMs: number, barrier?: (step: DoorbellStep) => Promise<void> | void) {
    const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
    const served: { key: number; id: number }[] = []
    const waiters: (() => void)[] = []
    const tick = new WakeTick(recheckMs)
    const scanner = new OwnerDoorbell(
      doorbell,
      (key, request) => {
        served.push({ key, id: request.id })
        for (const wake of waiters.splice(0)) wake()
      },
      tick,
      barrier,
    )
    const image = () => {
      const shared = allocateOwnerRequestArea()
      return {
        shared,
        guest: new OwnerRequestLane(shared, doorbell),
        owner: new OwnerLaneView(shared),
      }
    }
    const servedCount = async (count: number) => {
      const deadline = Date.now() + HANG_MS
      while (served.length < count) {
        if (Date.now() > deadline) throw new Error(`served ${served.length} of ${count}`)
        const { promise, resolve } = Promise.withResolvers<void>()
        waiters.push(resolve)
        await Promise.race([promise, Bun.sleep(50)])
      }
    }
    return { scanner, tick, served, image, servedCount, doorbell }
  }

  test("a publication between the final scan and the arm is served without the backstop", async () => {
    const hold = deferred()
    let held = false
    const scanned = deferred()
    const h = harness(HANG_MS * 10, async (step) => {
      if (step !== "scanned" || held) return
      held = true
      scanned.resolve()
      await hold.promise
    })
    const a = h.image()
    h.scanner.add(1, a.owner)
    await scanned.promise
    // The scan found nothing; publish before the scanner arms its wait.
    const id = a.guest.publish(new Uint8Array(1))
    hold.resolve()
    await h.servedCount(1)
    expect(h.served).toEqual([{ key: 1, id }])
    expect(h.scanner.stats.backstopFinds).toBe(0)
    h.scanner.stop()
  })

  test("a notify lost to the armed waiter is recovered by the backstop", async () => {
    const h = harness(20)
    const a = h.image()
    h.scanner.add(1, a.owner)
    await Bun.sleep(5)
    // Publish without ringing: as if the wake never reached the waiter.
    const words = new Int32Array(a.shared.lane)
    const state = new BigInt64Array(a.shared.lane, 0, 1)
    words[5] = 0
    Atomics.store(state, 0, (1n << 8n) | 1n)
    await h.servedCount(1)
    expect(h.served).toEqual([{ key: 1, id: 1 }])
    // The tick, not a notify, found it.
    expect(h.scanner.stats.backstopFinds).toBe(1)
    h.scanner.stop()
  })

  test("an armed doorbell takes one interval's ticks while idle and no timer per wake", () => {
    const fixture = fileURLToPath(new URL("./fixtures/doorbell-timers.ts", import.meta.url))
    const run = Bun.spawnSync(["bun", fixture], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: HANG_MS,
    })
    expect(run.stderr.toString()).toBe("")
    const report = JSON.parse(run.stdout.toString()) as {
      served: number
      idleTicks: number
      idleMaxTicks: number
      intervals: number
      timeouts: number
    }
    expect(report.served).toBe(50)
    expect(report.idleTicks).toBeLessThanOrEqual(report.idleMaxTicks)
    expect(report.intervals).toBe(1)
    expect(report.timeouts).toBe(0)
  })

  test("idle backstop ticks keep one native waiter on the doorbell", async () => {
    const h = harness(5)
    const a = h.image()
    h.scanner.add(1, a.owner)
    // Many ticks pass with the sequence unchanged.
    const deadline = Date.now() + HANG_MS
    while (h.scanner.stats.scans < 10 && Date.now() < deadline) await Bun.sleep(5)
    expect(h.scanner.stats.scans).toBeGreaterThanOrEqual(10)
    // A notify wakes every waiter armed on the doorbell: only the scanner's one.
    expect(Atomics.notify(new Int32Array(h.doorbell), 0)).toBe(1)
    h.scanner.stop()
  })

  test("the backstop tick cancels its interval once nothing waits on it", async () => {
    const tick = new WakeTick(5)
    await tick.next()
    await tick.next()
    expect(Reflect.get(tick, "interval")).toBeDefined()
    // No one asks for the next tick: one idle tick later the interval is gone.
    const deadline = Date.now() + HANG_MS
    while (Reflect.get(tick, "interval") !== undefined && Date.now() < deadline) await Bun.sleep(5)
    expect(Reflect.get(tick, "interval")).toBeUndefined()
    // A later wait starts it again.
    await tick.next()
    tick.stop()
    expect(Reflect.get(tick, "interval")).toBeUndefined()
  })

  test("a stopped doorbell scans no more", async () => {
    const h = harness(5)
    const a = h.image()
    h.scanner.add(1, a.owner)
    await Bun.sleep(20)
    h.scanner.stop()
    await Bun.sleep(1)
    const scans = h.scanner.stats.scans
    await Bun.sleep(40)
    expect(h.scanner.stats.scans).toBe(scans)
  })

  test("a publication before registration is served when the image registers", async () => {
    const h = harness(HANG_MS * 10)
    const a = h.image()
    const id = a.guest.publish(new Uint8Array(1))
    h.scanner.add(7, a.owner)
    await h.servedCount(1)
    expect(h.served).toEqual([{ key: 7, id }])
    h.scanner.stop()
  })

  test("a spurious ring rescans and serves nothing", async () => {
    const h = harness(HANG_MS * 10)
    const a = h.image()
    h.scanner.add(1, a.owner)
    const before = h.scanner.stats.scans
    Atomics.add(new Int32Array(h.doorbell), 0, 1)
    Atomics.notify(new Int32Array(h.doorbell), 0)
    const deadline = Date.now() + HANG_MS
    while (h.scanner.stats.scans === before && Date.now() < deadline) await Bun.sleep(1)
    expect(h.scanner.stats.scans).toBeGreaterThan(before)
    expect(h.served).toEqual([])
    h.scanner.stop()
  })

  test("a second image is served while the first image's request is still unanswered", async () => {
    const h = harness(HANG_MS * 10)
    const a = h.image()
    const b = h.image()
    h.scanner.add(1, a.owner)
    h.scanner.add(2, b.owner)
    a.guest.publish(new Uint8Array(1))
    await h.servedCount(1)
    // Image 1's request stays claimed (its fence or kernel wait is pending).
    const id = b.guest.publish(new Uint8Array(1))
    await h.servedCount(2)
    expect(h.served[1]).toEqual({ key: 2, id })
    h.scanner.stop()
  })

  test("sequential wakes and idle ticks attach O(1) reactions per promise", async () => {
    const counts = new WeakMap<object, number>()
    let maxPerPromise = 0
    const nativeThen = Promise.prototype.then
    const spy = spyOn(Promise.prototype, "then").mockImplementation(function <
      TResult1 = unknown,
      TResult2 = never,
    >(
      this: Promise<unknown>,
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      const next = (counts.get(this) ?? 0) + 1
      counts.set(this, next)
      if (next > maxPerPromise) maxPerPromise = next
      return Reflect.apply(nativeThen, this, [onfulfilled, onrejected]) as Promise<
        TResult1 | TResult2
      >
    })
    const h = harness(5)
    const a = h.image()
    try {
      h.scanner.add(1, a.owner)
      for (let round = 1; round <= 25; round++) {
        const id = a.guest.publish(new Uint8Array(1))
        await h.servedCount(round)
        a.owner.complete(id, 0)
      }
      await Promise.resolve()
      const beforeTicks = h.scanner.stats.scans
      const wake = Reflect.get(h.scanner, "wake") as object
      const armedBeforeTicks = Reflect.get(wake, "armed")
      expect(armedBeforeTicks).toBeDefined()
      const deadline = Date.now() + HANG_MS
      while (h.scanner.stats.scans < beforeTicks + 10 && Date.now() < deadline) await Bun.sleep(5)
      expect(h.scanner.stats.scans).toBeGreaterThanOrEqual(beforeTicks + 10)
      expect(Reflect.get(wake, "armed")).toBe(armedBeforeTicks)
      expect(maxPerPromise).toBeLessThanOrEqual(3)
      expect((Reflect.get(h.tick, "listeners") as Set<unknown>).size).toBeLessThanOrEqual(1)
    } finally {
      h.scanner.stop()
      h.tick.stop()
      spy.mockRestore()
    }
  })

  test("stop disarms any armed native waiter on the doorbell", async () => {
    const h = harness(HANG_MS * 10)
    const a = h.image()
    h.scanner.add(1, a.owner)
    // Let the loop finish its initial scan and arm the native wait.
    await Bun.sleep(5)
    h.scanner.stop()
    h.tick.stop()
    expect(Atomics.notify(new Int32Array(h.doorbell), 0)).toBe(0)
  })

  test("deleting the last lane parks and disarms the scanner until another lane is added", async () => {
    const h = harness(5)
    const a = h.image()
    const b = h.image()
    try {
      h.scanner.add(1, a.owner)
      const deadline = Date.now() + HANG_MS
      while (h.scanner.stats.scans < 3 && Date.now() < deadline) await Bun.sleep(5)
      expect(h.scanner.stats.scans).toBeGreaterThanOrEqual(3)
      h.scanner.delete(1)
      expect(Atomics.notify(new Int32Array(h.doorbell), 0)).toBe(0)
      const parkedScans = h.scanner.stats.scans
      await Bun.sleep(30)
      expect(h.scanner.stats.scans).toBe(parkedScans)
      // Adding a new lane resumes scanning and serves its requests.
      h.scanner.add(2, b.owner)
      const id = b.guest.publish(new Uint8Array(1))
      await h.servedCount(1)
      expect(h.served).toEqual([{ key: 2, id }])
    } finally {
      h.scanner.stop()
      h.tick.stop()
    }
  })

  test("consecutive immediate rescans yield a host task so pending control work runs", async () => {
    const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
    const shared = allocateOwnerRequestArea()
    const guest = new OwnerRequestLane(shared, doorbell)
    const owner = new OwnerLaneView(shared)
    const tick = new WakeTick(HANG_MS * 10)
    let published = 0
    let completed = 0
    const total = 500
    const done = deferred()
    const scanner = new OwnerDoorbell(
      doorbell,
      (_key, request) => {
        owner.complete(request.id, 0)
        completed++
        if (completed === total) done.resolve()
      },
      tick,
      (step) => {
        if (step !== "scanned" || published >= total) return
        published++
        guest.publish(new Uint8Array(1))
      },
    )
    let observedAtHostTask: number | undefined
    const hostTaskRan = deferred()
    setTimeout(() => {
      observedAtHostTask = completed
      hostTaskRan.resolve()
    }, 0)
    try {
      scanner.add(1, owner)
      await Promise.race([hostTaskRan.promise, Bun.sleep(HANG_MS)])
      await Promise.race([done.promise, Bun.sleep(HANG_MS)])
      expect(completed).toBe(total)
      expect(observedAtHostTask).toBeDefined()
      expect(observedAtHostTask!).toBeGreaterThan(0)
      expect(observedAtHostTask!).toBeLessThan(total)
      expect(observedAtHostTask!).toBeLessThanOrEqual(32)
    } finally {
      scanner.stop()
      tick.stop()
    }
  })

  test("a scan that keeps throwing surfaces its fault and restarts on a later task, not recursively", async () => {
    const { doorbell, guest, owner } = area()
    const tick = new WakeTick(HANG_MS * 10)
    const fault = new Error("scan fault")
    let faulty = true
    let scans = 0
    const served: number[] = []
    const servedOne = deferred()
    const faults: unknown[] = []
    const scanner = new OwnerDoorbell(
      doorbell,
      (_key, request) => {
        served.push(request.id)
        servedOne.resolve()
      },
      tick,
      undefined,
      () => {
        scans++
        if (faulty) throw fault
      },
      (error) => faults.push(error),
    )
    try {
      scanner.add(1, owner)
      // A synchronous restart would rescan, throw again and recurse until the stack overflows.
      expect(scans).toBe(1)
      expect(faults).toEqual([fault])
      // Registration and retirement during the backoff wait for the deferred restart too.
      const second = area()
      scanner.add(2, second.owner)
      scanner.rescan()
      expect(scans).toBe(1)
      expect(faults).toEqual([fault])
      // Nothing scans until the deferred restart, which serves the request published meanwhile.
      faulty = false
      const id = guest.publish(new Uint8Array(1))
      await Promise.race([servedOne.promise, Bun.sleep(HANG_MS)])
      expect(served).toEqual([id])
    } finally {
      scanner.stop()
      tick.stop()
    }
  })
})
