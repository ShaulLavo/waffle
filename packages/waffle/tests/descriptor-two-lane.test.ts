import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { descriptorKernelFd } from "../core/descriptors.js";
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { openInode } from "../core/fd-reopen.js";
import { FilesystemError } from "../core/filesystem.js";
import { encodePathBytes } from "../core/path-bytes.js";
import {
  RIGHTS_ALL,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_LINK_SOURCE,
  RIGHT_PATH_LINK_TARGET,
  RIGHT_PATH_OPEN,
  RIGHT_PATH_RENAME_SOURCE,
  RIGHT_PATH_RENAME_TARGET,
  RIGHT_PATH_UNLINK_FILE,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SOCK,
  FD_RIGHT_STAT,
  KernelProcessTable,
  SlotAccess,
  SlotKind,
} from "../vfs/kernel/index.js";
import {
  VfsRuntimeClient,
  createSiblingVfsIdentity,
  type VfsConnection,
} from "../vfs/runtime-bridge.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsKernelDispatcher } from "../vfs/transport/index.js";
import {
  LaneState,
  OpenFlagBit,
  VfsOpcode,
  WORD_ATTACH_GENERATION,
  WORD_STATE,
  WORD_TARGET_GENERATION,
  WORD_WAIT_SEQ,
} from "../vfs/transport/lane-layout.js";
import {
  describeSlot,
  grantOpenFlag,
  grantOpenPayload,
  installPipeSlots,
  narrowSlotGrant,
} from "../vfs/transport/slot-description.js";
import {
  createKernelLane,
  type KernelLane,
  type KernelLaneOptions,
} from "./fixtures/kernel-lane.js";
import { guestModule } from "./fixtures/publication-wasm.js";
import { GateState, OpenGate } from "./fixtures/sibling-open-gate.js";
import type { DelayedWordStore } from "./fixtures/delayed-word-store-worker.js";
import type { CallerContext } from "../vfs/types.js";
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  stallTestVfsWorker,
} from "./vfs-test-fs.js";

// Two lanes of one process share one fs context: one kernel fd table, one shared slot table and
// one grant per slot. Lane A and lane B are siblings (`createSiblingVfsIdentity`), as two threads
// of one process are.

const WASI_ENOTCAPABLE = 76;
const FDSTAT_OUT = 64;
const FDSTAT_BASE = FDSTAT_OUT + 8;
const FDSTAT_INHERITING = FDSTAT_OUT + 16;
const FILESTAT_OUT = 256;
const PATH_PTR = 512;
const SECOND_PATH_PTR = 768;
const SEEK_OUT = 896;
const WHENCE_SET = 0;
const WHENCE_CUR = 1;
const FD_OUT = 1024;
const PIN_TIMEOUT_MS = 10_000;
/** How long the kernel Worker holds a sibling's attach back: far longer than B's construction. */
const ATTACH_STALL_MS = 500;
const WASI_EINTR = 27;
/** When the acknowledgement a test withheld arrives anyway, if the lane failed to give up first. */
const WITHHELD_ACK_MS = 2000;
const GATE_POLL_MS = 50;
const utf8 = new TextEncoder();

const grantGuestModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
  { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
  { name: "path_create_directory", parameters: ["i32", "i32", "i32"] },
  { name: "path_unlink_file", parameters: ["i32", "i32", "i32"] },
  { name: "path_rename", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_link", parameters: ["i32", "i32", "i32", "i32", "i32", "i32", "i32"] },
]);

interface Lane extends KernelLane {
  fdstat(fd: number): {
    readonly errno: number;
    readonly base: bigint;
    readonly inheriting: bigint;
  };
  pathOpen(dirFd: number, path: string, base: bigint, inheriting: bigint): number | { fd: number };
}

function createLane(
  connection: { readonly client: VfsConnection; dispose(): void },
  options?: KernelLaneOptions,
): Lane {
  const lane = createKernelLane(connection, grantGuestModule, options);
  const { memory, call } = lane;
  return {
    ...lane,
    fdstat(fd) {
      const errno = call("fd_fdstat_get", fd, FDSTAT_OUT);
      const view = new DataView(memory.buffer);
      return {
        errno,
        base: view.getBigUint64(FDSTAT_BASE, true),
        inheriting: view.getBigUint64(FDSTAT_INHERITING, true),
      };
    },
    pathOpen(dirFd, path, base, inheriting) {
      const bytes = utf8.encode(path);
      new Uint8Array(memory.buffer, PATH_PTR, bytes.byteLength).set(bytes);
      const errno = call(
        "path_open",
        dirFd,
        0,
        PATH_PTR,
        bytes.byteLength,
        0,
        base,
        inheriting,
        0,
        FD_OUT,
      );
      if (errno !== 0) return errno;
      return { fd: new DataView(memory.buffer).getUint32(FD_OUT, true) };
    },
  };
}

/** Lane A and its sibling lane B over one fs context, with `/file` present. */
function withSiblingLanes(run: (a: Lane, b: Lane) => void): void {
  const identity = createTestVfsIdentity();
  const a = createLane(connectTestVfsIdentity(identity));
  let b: Lane | undefined;
  try {
    b = createLane(connectTestVfsIdentity(createSiblingVfsIdentity(identity)), { sibling: true });
    a.fs.writeFile("/file", utf8.encode("two lanes"));
    run(a, b);
  } finally {
    try {
      b?.dispose();
    } finally {
      a.dispose();
    }
  }
}

/**
 * Lane B's first use of lane A's descriptor `fd`, as a second thread warming its cache: B adopts
 * the process's slot at the same number.
 */
function warmInB(a: Lane, b: Lane, fd: number): number {
  expect(b.wasi.descriptors.peek(fd)).toBeUndefined();
  const adopted = b.wasi.descriptors.get(fd)!;
  const owner = a.wasi.descriptors.get(fd)!;
  expect(descriptorKernelFd(adopted)).toBe(fd);
  expect(adopted.rightsBase).toBe(owner.rightsBase);
  expect(adopted.rightsInheriting).toBe(owner.rightsInheriting);
  return fd;
}

test("B's cached preopen follows A's narrowing: fdstat, guest path_open and kernel path_open", () => {
  withSiblingLanes((a, b) => {
    const dirA = { fd: 3 };
    expect(a.wasi.descriptors.get(dirA.fd)?.preopen).toBe("/");
    const dirB = warmInB(a, b, dirA.fd);
    expect(b.wasi.descriptors.get(dirB)?.preopen).toBe("/");
    const initial = b.fdstat(dirB);
    expect(initial).toEqual(a.fdstat(dirA.fd));
    expect(initial.inheriting & RIGHT_FD_WRITE).toBe(RIGHT_FD_WRITE);
    const before = b.pathOpen(dirB, "file", RIGHT_FD_WRITE, 0n);
    if (typeof before === "number") throw new Error(`open before narrowing failed: ${before}`);
    expect(b.call("fd_close", before.fd)).toBe(0);

    // A removes the inheriting write right from the directory slot both lanes share.
    const narrowed = initial.inheriting & ~RIGHT_FD_WRITE;
    expect(a.call("fd_fdstat_set_rights", dirA.fd, initial.base, narrowed)).toBe(0);

    // B's next look at its cached binding sees the kernel's exact grant.
    expect(b.fdstat(dirB)).toEqual({ errno: 0, base: initial.base, inheriting: narrowed });
    expect(b.pathOpen(dirB, "file", RIGHT_FD_WRITE, 0n)).toBe(WASI_ENOTCAPABLE);
    const child = b.pathOpen(dirB, "file", RIGHT_FD_READ, 0n);
    if (typeof child === "number") throw new Error(`child open failed: ${child}`);
    expect(b.fdstat(child.fd)).toEqual({ errno: 0, base: RIGHT_FD_READ, inheriting: 0n });
    const childKfd = descriptorKernelFd(b.wasi.descriptors.get(child.fd)!)!;
    expect(describeSlot(b.fs.client, childKfd).grant).toEqual({
      base: RIGHT_FD_READ,
      inheriting: 0n,
    });

    // The kernel itself refuses a request outside the grant, whatever the guest cached.
    const kernelDir = descriptorKernelFd(b.wasi.descriptors.get(dirB)!)!;
    const authority = { fd: kernelDir, incarnation: 0 };
    const request = { base: RIGHT_FD_WRITE, inheriting: 0n, authority };
    const refused = b.fs.client.invokeSync(
      VfsOpcode.OPENAT,
      OpenFlagBit.READ | grantOpenFlag(request),
      BigInt(kernelDir),
      0n,
      0n,
      grantOpenPayload(request, encodePathBytes("file")),
    );
    expect(refused.errno).toBe(Errno.ENOTCAPABLE);
    const noPathOpen = initial.base & ~RIGHT_PATH_OPEN;
    expect(a.call("fd_fdstat_set_rights", dirA.fd, noPathOpen, narrowed)).toBe(0);
    const readOnly = { base: RIGHT_FD_READ, inheriting: 0n, authority };
    const refusedOpen = b.fs.client.invokeSync(
      VfsOpcode.OPENAT,
      OpenFlagBit.READ | grantOpenFlag(readOnly),
      BigInt(kernelDir),
      0n,
      0n,
      grantOpenPayload(readOnly, encodePathBytes("file")),
    );
    expect(refusedOpen.errno).toBe(Errno.ENOTCAPABLE);
    expect(b.pathOpen(dirB, "file", RIGHT_FD_READ, 0n)).toBe(WASI_ENOTCAPABLE);
  });
});

test("the kernel authorizes cwd, parent-handle and reused-handle opens against the authority's grant", () => {
  withSiblingLanes((a, b) => {
    const root = b.wasi.descriptors.get(3)!;
    if (root.resource.kind !== "directory") throw new Error("fd 3 is not the root preopen");
    const rootHandle = root.resource.handle;
    const rootKfd = descriptorKernelFd(root)!;
    const request = { base: RIGHT_FD_READ, inheriting: 0n };
    const cwdOpen = (authorityFd: number) =>
      b.fs.client.invokeSync(
        VfsOpcode.OPENAT,
        OpenFlagBit.READ | OpenFlagBit.WASI_GRANT,
        -1n,
        0n,
        0n,
        grantOpenPayload(
          { ...request, authority: { fd: authorityFd, incarnation: 0 } },
          encodePathBytes("file"),
        ),
      );
    const opened = cwdOpen(rootKfd);
    expect(opened.errno).toBe(0);
    b.fs.client.closeFdSync(Number(opened.res));
    expect(cwdOpen(-1).errno).toBe(Errno.ENOTCAPABLE);

    // A reused handle opens its own description, authorized for this grant.
    const grant = { ...request, authority: rootHandle };
    const reused = b.fs.retain(rootHandle, { access: "read", grant });
    expect(reused).not.toBe(rootHandle);
    const reusedKfd = b.fs.descriptorControl.inspectHandle(reused)!.kernelFd;
    expect(describeSlot(b.fs.client, reusedKfd).grant).toEqual(request);
    b.fs.release(reused);

    const missing = b.fs.resolve(rootHandle, "sub");
    if (typeof missing === "number") throw new Error(`resolve failed: ${missing}`);
    const sub = b.fs.create(missing, "directory", true);
    if (typeof sub !== "number") throw new Error(`mkdir failed: ${sub.error}`);

    // A drops path_open from B's root preopen slot in the kernel; B's guest cache never sees it.
    narrowSlotGrant(
      a.fs.client,
      rootKfd,
      root.rightsBase & ~RIGHT_PATH_OPEN,
      root.rightsInheriting,
    );
    expect(cwdOpen(rootKfd).errno).toBe(Errno.ENOTCAPABLE);
    expect(() => b.fs.retain(sub, { access: "read", grant })).toThrow(
      expect.objectContaining({ errno: WASI_ENOTCAPABLE }),
    );
    expect(() => b.fs.retain(rootHandle, { access: "read", grant })).toThrow(
      expect.objectContaining({ errno: WASI_ENOTCAPABLE }),
    );
  });
});

test("B's cached file grant loses fd_filestat_get when A keeps only read and poll rights", () => {
  withSiblingLanes((a, b) => {
    const fileA = a.pathOpen(3, "file", RIGHTS_ALL, 0n);
    if (typeof fileA === "number") throw new Error(`open failed: ${fileA}`);
    const fileB = warmInB(a, b, fileA.fd);
    expect(b.call("fd_filestat_get", fileB, FILESTAT_OUT)).toBe(0);

    const kept = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
    expect(a.call("fd_fdstat_set_rights", fileA.fd, kept, 0n)).toBe(0);

    // Poll still needs the kernel's coarse stat access, so the slot keeps it, but the exact grant
    // no longer holds RIGHT_FD_FILESTAT_GET.
    const kernelFd = descriptorKernelFd(a.wasi.descriptors.get(fileA.fd)!)!;
    expect((b.fs.client.readSlot(kernelFd)!.access & SlotAccess.STAT) !== 0).toBe(true);
    expect(describeSlot(b.fs.client, kernelFd).grant.base & RIGHT_FD_FILESTAT_GET).toBe(0n);
    expect(b.call("fd_filestat_get", fileB, FILESTAT_OUT)).toBe(WASI_ENOTCAPABLE);
    expect(b.fdstat(fileB)).toEqual({ errno: 0, base: kept, inheriting: 0n });
  });
});

test("the kernel refuses a request whose right A drops between B's check and B's request", () => {
  withSiblingLanes((a, b) => {
    const fileA = a.pathOpen(3, "file", RIGHTS_ALL, 0n);
    if (typeof fileA === "number") throw new Error(`open failed: ${fileA}`);
    const fileB = warmInB(a, b, fileA.fd);
    const kernelFd = descriptorKernelFd(b.wasi.descriptors.get(fileB)!)!;

    // B has validated its cached grant; A narrows the slot just before B's FSTAT reaches the kernel.
    const client = b.fs.client;
    const invoke = client.invokeSync.bind(client);
    let narrowed = false;
    client.invokeSync = (opcode, flags, arg0, ...rest) => {
      if (opcode === VfsOpcode.FSTAT && arg0 === BigInt(kernelFd) && !narrowed) {
        narrowed = true;
        const kept = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE;
        expect(a.call("fd_fdstat_set_rights", fileA.fd, kept, 0n)).toBe(0);
      }
      return invoke(opcode, flags, arg0, ...rest);
    };
    expect(b.call("fd_filestat_get", fileB, FILESTAT_OUT)).toBe(WASI_ENOTCAPABLE);
    expect(narrowed).toBe(true);
  });
});

/** Count the `DESCRIBE_SLOT` calls lane `lane` makes from now on. */
function countDescribes(lane: Lane): { readonly count: number } {
  const client = lane.fs.client;
  const invoke = client.invokeSync.bind(client);
  const counter = { count: 0 };
  client.invokeSync = (opcode, ...rest) => {
    if (opcode === VfsOpcode.DESCRIBE_SLOT) counter.count++;
    return invoke(opcode, ...rest);
  };
  return counter;
}

/**
 * Make lane `lane` read as it does before the owner acknowledges its attach: its lock-free slot
 * reads answer nothing until it waits for the acknowledgement, which then arrives. Counts the waits.
 */
function pendingAttach(lane: Lane): { readonly waits: number } {
  const client = lane.fs.client;
  const read = client.readSlotStatus;
  const settle = client.settleAttachSync;
  const counter = { waits: 0 };
  client.readSlotStatus = () => undefined;
  client.settleAttachSync = () => {
    counter.waits++;
    client.readSlotStatus = read;
    client.settleAttachSync = settle;
    return settle.call(client);
  };
  return counter;
}

test("a lane whose attach is pending adopts, opens through and closes A's descriptors", () => {
  withSiblingLanes((a, b) => {
    const fileA = a.pathOpen(3, "file", RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET, 0n);
    if (typeof fileA === "number") throw new Error(`open failed: ${fileA}`);
    const pending = pendingAttach(b);
    expect(b.wasi.descriptors.get(3)?.preopen).toBe("/");
    expect(pending.waits).toBe(1);
    expect(typeof b.pathOpen(3, "file", RIGHT_FD_READ, 0n)).toBe("object");
    expect(b.call("fd_close", fileA.fd)).toBe(0);
    expect(a.fdstat(fileA.fd).errno).toBe(8);
  });
});

test("a lane whose attach is pending never places a descriptor over a slot the process holds", () => {
  withSiblingLanes((a, b) => {
    const pending = pendingAttach(b);
    expect(b.wasi.descriptors.occupied(3)).toBe(true);
    expect(pending.waits).toBe(1);
    const description = a.wasi.descriptors.get(3)!.description;
    pendingAttach(b);
    expect(() =>
      b.wasi.descriptors.addAt(3, description, { rightsBase: 0n, rightsInheriting: 0n }),
    ).toThrow("descriptor 3 is already open");
    expect(a.wasi.descriptors.get(3)?.preopen).toBe("/");
  });
});

test("a sibling lane's first adopt waits for a real attach the kernel has not yet acknowledged", () => {
  const identity = createTestVfsIdentity();
  const a = createLane(connectTestVfsIdentity(identity));
  let b: Lane | undefined;
  try {
    // The kernel Worker reaches B's attach only after the stall, so B's first adopt runs before
    // the acknowledgement. B carries no target generation, as a lane attached without one does.
    // The outcome holds even if this thread pauses past the stall; the attach is then merely done.
    stallTestVfsWorker(ATTACH_STALL_MS);
    b = createLane(connectTestVfsIdentity(createSiblingVfsIdentity(identity)), { sibling: true });
    const ctrl = b.fs.client.view.ctrl;
    expect(Atomics.load(ctrl, WORD_TARGET_GENERATION)).toBe(0);
    expect(b.wasi.descriptors.get(3)?.preopen).toBe("/");
    expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).not.toBe(0);
  } finally {
    try {
      b?.dispose();
    } finally {
      a.dispose();
    }
  }
});

test("a claimed signal fails a lane's first descriptor use with EINTR while its attach is unacknowledged", () => {
  let pending = false;
  const identity = createTestVfsIdentity();
  const a = createLane(connectTestVfsIdentity(identity));
  const b = createLane(connectTestVfsIdentity(createSiblingVfsIdentity(identity)), {
    sibling: true,
    interruptPending: () => pending,
  });
  const ctrl = b.fs.client.view.ctrl;
  let late: Worker | undefined;
  try {
    expect(b.fs.client.settleAttachSync()).toBe(true);
    const attached = Atomics.load(ctrl, WORD_ATTACH_GENERATION);
    // B looks as it does before the kernel acknowledges its attach, and a signal its image claims
    // arrives. Should B wait anyway, the acknowledgement lands later and the call goes through.
    Atomics.store(ctrl, WORD_ATTACH_GENERATION, 0);
    late = new Worker(new URL("./fixtures/delayed-word-store-worker.ts", import.meta.url).href, {
      type: "module",
    });
    late.postMessage({
      cells: ctrl,
      index: WORD_ATTACH_GENERATION,
      value: attached,
      wakeIndex: WORD_WAIT_SEQ,
      delayMs: WITHHELD_ACK_MS,
    } satisfies DelayedWordStore);
    pending = true;
    expect(b.fdstat(3).errno).toBe(WASI_EINTR);
    // Once the handler ran and the acknowledgement arrived, the same call adopts A's descriptor.
    pending = false;
    Atomics.store(ctrl, WORD_ATTACH_GENERATION, attached);
    expect(b.fdstat(3).errno).toBe(0);
  } finally {
    late?.terminate();
    try {
      b.dispose();
    } finally {
      a.dispose();
    }
  }
});

test("a slot read that misses just before the acknowledgement lands settles and reads again", () => {
  withSiblingLanes((_a, b) => {
    const client = b.fs.client;
    expect(client.settleAttachSync()).toBe(true);
    // B's read races the acknowledgement: it sees nothing, and the acknowledgement is already
    // there when B looks again.
    const read = client.readSlotStatus;
    const misses = { count: 0 };
    client.readSlotStatus = () => {
      client.readSlotStatus = read;
      misses.count++;
      return undefined;
    };
    expect(b.wasi.descriptors.get(3)?.preopen).toBe("/");
    expect(misses.count).toBe(1);
  });
});

test("a lane settles its attach at once once acknowledged, and reports a lost owner", () => {
  withSiblingLanes((_a, b) => {
    const client = b.fs.client;
    const ctrl = client.view.ctrl;
    expect(client.settleAttachSync()).toBe(true);
    expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).not.toBe(0);
    const state = Atomics.load(ctrl, WORD_STATE);
    try {
      Atomics.store(ctrl, WORD_STATE, LaneState.OWNER_LOST);
      expect(client.settleAttachSync()).toBe(false);
    } finally {
      Atomics.store(ctrl, WORD_STATE, state);
    }
  });
});

test("B binds a dup and a path_open at the slot's real generation, with no describe call", () => {
  withSiblingLanes((_a, b) => {
    // B's first use of the root preopen adopts it: one describe, before the count starts.
    expect(b.wasi.descriptors.get(3)?.preopen).toBe("/");
    const describes = countDescribes(b);
    const opened = b.pathOpen(3, "file", RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET, 0n);
    if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
    expect(b.fdstat(opened.fd).errno).toBe(0);
    expect(b.call("fd_filestat_get", opened.fd, FILESTAT_OUT)).toBe(0);
    const duplicate = b.wasi.descriptors.dup(opened.fd);
    expect(b.fdstat(duplicate).errno).toBe(0);
    expect(b.call("fd_filestat_get", duplicate, FILESTAT_OUT)).toBe(0);
    expect(describes.count).toBe(0);
  });
});

test("a narrowing that lands the slot generation on B's dup fd number still reaches B", () => {
  withSiblingLanes((a, b) => {
    const opened = b.pathOpen(3, "file", RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET, 0n);
    if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
    // Dup until the new slot's number is even and ahead of its generation: generations move in
    // steps of two, so A's narrowing can then land the generation exactly on the fd number.
    let duplicate = b.wasi.descriptors.dup(opened.fd);
    let kernelFd = descriptorKernelFd(b.wasi.descriptors.get(duplicate)!)!;
    while (kernelFd % 2 !== 0 || b.fs.client.readSlot(kernelFd)!.generation >= kernelFd) {
      duplicate = b.wasi.descriptors.dup(opened.fd);
      kernelFd = descriptorKernelFd(b.wasi.descriptors.get(duplicate)!)!;
    }
    expect(b.fdstat(duplicate).base).toBe(RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET);
    const full = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET;
    while (b.fs.client.readSlot(kernelFd)!.generation < kernelFd - 2) {
      narrowSlotGrant(a.fs.client, kernelFd, full, 0n);
    }
    const narrowed = narrowSlotGrant(a.fs.client, kernelFd, RIGHT_FD_READ, 0n);
    expect(narrowed.generation).toBe(kernelFd);
    expect(b.fdstat(duplicate)).toEqual({ errno: 0, base: RIGHT_FD_READ, inheriting: 0n });
    expect(b.call("fd_filestat_get", duplicate, FILESTAT_OUT)).toBe(WASI_ENOTCAPABLE);
  });
});

const FLAG_RIGHTS = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET | RIGHT_FD_FDSTAT_SET_FLAGS;

/** Each of a lane's own flag changes: status flags and close-on-exec, one way, then back. */
const OWN_FLAG_CHANGES: readonly ((lane: Lane, fd: number) => number)[] = [
  (lane, fd) => lane.call("fd_fdstat_set_flags", fd, FDFLAG_NONBLOCK),
  (lane, fd) => lane.wasi.descriptors.setCloexec(fd, true),
  (lane, fd) => lane.call("fd_fdstat_set_flags", fd, 0),
  (lane, fd) => lane.wasi.descriptors.setCloexec(fd, false),
];

test("a lane's own flag and close-on-exec changes keep its cached grant, with no describe call", () => {
  withSiblingLanes((_a, b) => {
    const opened = b.pathOpen(3, "file", FLAG_RIGHTS, 0n);
    if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
    expect(b.fdstat(opened.fd).errno).toBe(0);
    const describes = countDescribes(b);
    for (const change of OWN_FLAG_CHANGES.concat(OWN_FLAG_CHANGES)) {
      expect(change(b, opened.fd)).toBe(0);
      expect(b.fdstat(opened.fd)).toEqual({ errno: 0, base: FLAG_RIGHTS, inheriting: 0n });
      expect(b.call("fd_filestat_get", opened.fd, FILESTAT_OUT)).toBe(0);
    }
    expect(describes.count).toBe(0);
  });
});

test("a narrowing that lands between B's check and B's own flag change still reaches B", () => {
  withSiblingLanes((a, b) => {
    const client = b.fs.client;
    const fcntl = client.fcntlFdSync.bind(client);
    for (const change of OWN_FLAG_CHANGES) {
      const opened = b.pathOpen(3, "file", FLAG_RIGHTS, 0n);
      if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
      const kernelFd = descriptorKernelFd(b.wasi.descriptors.get(opened.fd)!)!;
      expect(b.fdstat(opened.fd).errno).toBe(0);
      // A narrows the slot just before B's flag change reaches the kernel.
      const kept = RIGHT_FD_READ | RIGHT_FD_FDSTAT_SET_FLAGS;
      let narrowed = false;
      client.fcntlFdSync = (fd, ...rest) => {
        if (fd === kernelFd && !narrowed) {
          narrowed = true;
          narrowSlotGrant(a.fs.client, kernelFd, kept, 0n);
        }
        return fcntl(fd, ...rest);
      };
      expect(change(b, opened.fd)).toBe(0);
      client.fcntlFdSync = fcntl;
      expect(narrowed).toBe(true);
      expect(b.fdstat(opened.fd)).toEqual({ errno: 0, base: kept, inheriting: 0n });
      expect(b.call("fd_filestat_get", opened.fd, FILESTAT_OUT)).toBe(WASI_ENOTCAPABLE);
      expect(b.call("fd_close", opened.fd)).toBe(0);
    }
  });
});

test("T-I1: opens and pipes racing from sibling lanes on two threads get distinct kernel slots", async () => {
  const rounds = 32;
  const identity = createTestVfsIdentity();
  const a = createLane(connectTestVfsIdentity(identity));
  const b = connectTestVfsIdentity(createSiblingVfsIdentity(identity));
  const worker = new Worker(new URL("./fixtures/sibling-open-worker.ts", import.meta.url).href, {
    type: "module",
  });
  try {
    a.fs.writeFile("/file", utf8.encode("two threads"));
    const gate = new Int32Array(new SharedArrayBuffer(OpenGate.WORDS * 4));
    const reply = new Promise<readonly number[]>((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error));
        else resolve(data.fds);
      };
      worker.onerror = (event) => reject(new Error(event.message));
    });
    worker.postMessage({ connection: b.client, gate: gate.buffer, rounds, path: "/file" }, [
      b.client.port,
    ]);
    while (Atomics.load(gate, OpenGate.READY) !== GateState.OPEN) {
      Atomics.wait(gate, OpenGate.READY, GateState.CLOSED, GATE_POLL_MS);
    }
    // Release B's thread and run A's opens at the same time, so both lanes' opens are in flight.
    Atomics.store(gate, OpenGate.GO, GateState.OPEN);
    Atomics.notify(gate, OpenGate.GO);
    const path = encodePathBytes("/file");
    const fromA = Array.from({ length: rounds }, () => {
      const [read, write] = installPipeSlots(a.fs.client, 0n, 0n, false);
      return [a.fs.client.openSync(path, { access: "read" }), read.fd, write.fd];
    }).flat();
    const fromB = await reply;
    const all = fromA.concat(fromB);
    // Each round makes one file slot and two pipe-end slots on each lane.
    expect(new Set(all).size).toBe(2 * 3 * rounds);
    for (const fd of all) a.fs.client.closeFdSync(fd);
  } finally {
    worker.terminate();
    b.dispose();
    a.dispose();
  }
});

test("a sibling lane must attach with its context's caller", async () => {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: new TmpfsDriver({ rootMode: 0o777 }) });
  const processTable = new KernelProcessTable(engine);
  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
  const ports: MessagePort[] = [];
  const attach = (caller: CallerContext) => {
    const lane = supervisor.admitLane();
    const channel = new MessageChannel();
    ports.push(channel.port1, channel.port2);
    return dispatcher.attachLaneSettled(lane.view, channel.port1, { caller });
  };
  const caller: CallerContext = { contextKey: 300, uid: 1000, gid: 1000, umask: 0o022 };
  try {
    expect(await attach(caller)).toBe(true);
    expect(await attach(caller)).toBe(true);
    try {
      await attach({ ...caller, uid: 0 });
      throw new Error("expected EPERM");
    } catch (err) {
      expect(err).toBeInstanceOf(VfsErrnoError);
      expect((err as VfsErrnoError).errno).toBe(Errno.EPERM);
    }
    expect(processTable.requireProcess(caller.contextKey).caller.uid).toBe(caller.uid);
  } finally {
    await dispatcher.close();
    for (const port of ports) port.close();
    supervisor.terminateOwner("test cleanup");
  }
});

// ---- Direct-plane pins (I1) and settle-at-commit (T-I8) across sibling lanes ----

const SOCKET_RIGHTS = FD_RIGHT_READ | FD_RIGHT_STAT | FD_RIGHT_POLL | FD_RIGHT_SOCK;

interface SiblingContext {
  readonly a: VfsRuntimeClient;
  readonly b: VfsRuntimeClient;
  readonly drops: number[];
  install(endpointId: number): Promise<{ readonly fd: number; readonly incarnation: number }>;
}

async function withSharedSiblings(run: (ctx: SiblingContext) => Promise<void>): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  const drops: number[] = [];
  const clients: VfsRuntimeClient[] = [];
  try {
    await sharedFs.ready();
    const unsubscribe = sharedFs
      .socketKernelBridge()
      .onSocketLastRefDrop((endpointId) => drops.push(endpointId));
    const identity = sharedFs.createIdentity();
    const a = new VfsRuntimeClient(sharedFs.connect(identity));
    clients.push(a);
    a.getcwd();
    const b = new VfsRuntimeClient(sharedFs.connectSibling(identity));
    clients.push(b);
    b.getcwd();
    const context = await sharedFs.host.getProcessContext(identity.contextKey);
    const install = async (endpointId: number) => {
      const [installed] = await sharedFs.host.installSocketFds({
        contextKey: context.contextKey,
        contextIncarnation: context.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          { endpointId, datagram: false, cloexec: false, nonBlock: false, rights: SOCKET_RIGHTS },
        ],
      });
      return { fd: installed!.fd, incarnation: installed!.slotIncarnation };
    };
    try {
      await run({ a, b, drops, install });
    } finally {
      unsubscribe();
    }
  } finally {
    for (const client of clients) client.dispose();
    await sharedFs.dispose();
  }
}

async function waitForDrop(drops: readonly number[], endpointId: number): Promise<void> {
  const deadline = Date.now() + PIN_TIMEOUT_MS;
  while (!drops.includes(endpointId)) {
    if (Date.now() >= deadline) throw new Error(`endpoint ${endpointId} was never reclaimed`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Let in-flight kernel events reach this thread, so a drop that already happened is visible. */
async function drainEvents(ctx: SiblingContext): Promise<void> {
  await ctx.a.client.getcwd();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test("T-I8: A's last-slot close and dup2 reply while B pins; reclamation waits for B's unpin", async () => {
  await withSharedSiblings(async (ctx) => {
    const closing = await ctx.install(801);
    const pinned = ctx.b.client.pinSlot(
      closing.fd,
      SlotKind.SOCKET,
      SlotAccess.READ,
      closing.incarnation,
    );
    expect(pinned?.endpointId).toBe(801);
    await ctx.a.client.closeFd(closing.fd, closing.incarnation);
    expect(ctx.a.client.readSlot(closing.fd)).toBeUndefined();
    expect(ctx.b.client.readSlot(closing.fd)).toBeUndefined();
    await drainEvents(ctx);
    expect(ctx.drops.includes(801)).toBe(false);
    ctx.b.client.unpinSlot();
    await waitForDrop(ctx.drops, 801);

    const source = await ctx.install(802);
    const target = await ctx.install(803);
    expect(
      ctx.b.client.pinSlot(target.fd, SlotKind.SOCKET, SlotAccess.READ, target.incarnation)
        ?.endpointId,
    ).toBe(803);
    expect(await ctx.a.client.dup2(source.fd, target.fd)).toBe(target.fd);
    expect(ctx.b.client.readSlot(target.fd)?.endpointId).toBe(802);
    await drainEvents(ctx);
    expect(ctx.drops.includes(803)).toBe(false);
    ctx.b.client.unpinSlot();
    await waitForDrop(ctx.drops, 803);
    expect(ctx.drops.includes(802)).toBe(false);
  });
});

test("I1: B's pins racing A's close and dup2 never outlive a reclaimed endpoint", async () => {
  await withSharedSiblings(async (ctx) => {
    let pinnedRounds = 0;
    for (let round = 0; round < 24; round++) {
      const victim = await ctx.install(900 + round * 2);
      const replacement = round % 2 === 1 ? await ctx.install(901 + round * 2) : undefined;
      const settled =
        replacement === undefined
          ? ctx.a.client.closeFd(victim.fd, victim.incarnation)
          : ctx.a.client.dup2(replacement.fd, victim.fd);
      // Pin attempts race the kernel's commit; `round` staggers where they land.
      let pin: ReturnType<typeof ctx.b.client.pinSlot> = undefined;
      for (let spin = 0; spin <= round * 64 && !pin; spin++) {
        pin = ctx.b.client.pinSlot(victim.fd, SlotKind.SOCKET, SlotAccess.READ, victim.incarnation);
      }
      await settled;
      if (pin) {
        pinnedRounds++;
        expect(pin.endpointId).toBe(900 + round * 2);
        await drainEvents(ctx);
        expect(ctx.drops.includes(900 + round * 2)).toBe(false);
        ctx.b.client.unpinSlot();
      }
      await waitForDrop(ctx.drops, 900 + round * 2);
      if (replacement === undefined) continue;
      expect(ctx.b.client.readSlot(victim.fd)?.endpointId).toBe(901 + round * 2);
      await ctx.a.client.closeFd(victim.fd);
      await ctx.a.client.closeFd(replacement.fd);
      await waitForDrop(ctx.drops, 901 + round * 2);
    }
    expect(pinnedRounds).toBeGreaterThan(0);
  });
});

/** Write `path` into `lane`'s memory at `ptr`; returns its byte length. */
function putPath(lane: Lane, ptr: number, path: string): number {
  const bytes = utf8.encode(path);
  new Uint8Array(lane.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return bytes.byteLength;
}

function kernelFdOf(lane: Lane, fd: number): number {
  return descriptorKernelFd(lane.wasi.descriptors.get(fd)!)!;
}

/**
 * Have A drop `dropped` from slot `kernelFd`'s grant just before B's first `opcode` request
 * reaches the kernel. The returned function restores B's client and reports whether A narrowed.
 */
function dropBeforeRequest(
  a: Lane,
  b: Lane,
  opcode: number,
  kernelFd: number,
  dropped: bigint,
): () => boolean {
  const client = b.fs.client;
  const invoke = client.invokeSync.bind(client);
  let narrowed = false;
  client.invokeSync = (op, ...rest) => {
    if (op === opcode && !narrowed) {
      narrowed = true;
      const { grant } = describeSlot(a.fs.client, kernelFd);
      narrowSlotGrant(a.fs.client, kernelFd, grant.base & ~dropped, grant.inheriting);
    }
    return invoke(op, ...rest);
  };
  return () => {
    client.invokeSync = invoke;
    return narrowed;
  };
}

/** Whether `/file` can still be opened from `lane`'s root preopen. */
function fileExists(lane: Lane, path: string): boolean {
  return typeof lane.pathOpen(3, path, RIGHT_FD_READ, 0n) !== "number";
}

test("the kernel refuses an unlink whose directory right A drops just before B's UNLINK_AT", () => {
  withSiblingLanes((a, b) => {
    const len = putPath(b, PATH_PTR, "file");
    const restore = dropBeforeRequest(
      a,
      b,
      VfsOpcode.UNLINK_AT,
      kernelFdOf(b, 3),
      RIGHT_PATH_UNLINK_FILE,
    );
    expect(b.call("path_unlink_file", 3, PATH_PTR, len)).toBe(WASI_ENOTCAPABLE);
    expect(restore()).toBe(true);
    expect(fileExists(b, "file")).toBe(true);
  });
});

test("the kernel checks fd_seek's right at SEEK, and a cursor read needs only fd_tell", () => {
  withSiblingLanes((a, b) => {
    const opened = b.pathOpen(3, "file", RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL, 0n);
    if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
    const kernelFd = kernelFdOf(b, opened.fd);
    const client = b.fs.client;
    const seek = client.seekSync.bind(client);
    let narrowed = 0;
    client.seekSync = (fd, ...rest) => {
      if (fd === kernelFd && narrowed === 0) {
        narrowed++;
        narrowSlotGrant(a.fs.client, kernelFd, RIGHT_FD_READ | RIGHT_FD_TELL, 0n);
      }
      return seek(fd, ...rest);
    };
    try {
      // A keeps fd_tell but drops fd_seek just before B's seek reaches the kernel.
      expect(b.call("fd_seek", opened.fd, 1n, WHENCE_SET, SEEK_OUT)).toBe(WASI_ENOTCAPABLE);
      expect(narrowed).toBe(1);
      // Seeking by 0 from the cursor reads it, which fd_tell alone authorizes.
      expect(b.call("fd_seek", opened.fd, 0n, WHENCE_CUR, SEEK_OUT)).toBe(0);
      expect(new DataView(b.memory.buffer).getBigUint64(SEEK_OUT, true)).toBe(0n);
    } finally {
      client.seekSync = seek;
    }
  });
});

test("a cursor read keeps working when A drops fd_seek just before it, since fd_tell is held", () => {
  withSiblingLanes((a, b) => {
    const opened = b.pathOpen(3, "file", RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL, 0n);
    if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
    const kernelFd = kernelFdOf(b, opened.fd);
    const client = b.fs.client;
    const seek = client.seekSync.bind(client);
    client.seekSync = (fd, ...rest) => {
      client.seekSync = seek;
      narrowSlotGrant(a.fs.client, kernelFd, RIGHT_FD_READ | RIGHT_FD_TELL, 0n);
      return seek(fd, ...rest);
    };
    try {
      expect(b.call("fd_seek", opened.fd, 0n, WHENCE_CUR, SEEK_OUT)).toBe(0);
      expect(client.seekSync).toBe(seek);
    } finally {
      client.seekSync = seek;
    }
  });
});

/** A two-directory operation, the right each side needs, and the request that carries it. */
const TWO_DIRECTORY_OPS = [
  {
    name: "path_rename",
    opcode: VfsOpcode.RENAME_AT,
    source: RIGHT_PATH_RENAME_SOURCE,
    target: RIGHT_PATH_RENAME_TARGET,
    call: (lane: Lane, dir: number, fromLen: number, toLen: number) =>
      lane.call("path_rename", 3, PATH_PTR, fromLen, dir, SECOND_PATH_PTR, toLen),
  },
  {
    name: "path_link",
    opcode: VfsOpcode.LINK_AT,
    source: RIGHT_PATH_LINK_SOURCE,
    target: RIGHT_PATH_LINK_TARGET,
    call: (lane: Lane, dir: number, fromLen: number, toLen: number) =>
      lane.call("path_link", 3, 0, PATH_PTR, fromLen, dir, SECOND_PATH_PTR, toLen),
  },
] as const;

for (const op of TWO_DIRECTORY_OPS) {
  for (const side of ["source", "target"] as const) {
    test(`the kernel refuses ${op.name} when A drops the ${side} directory's right just before it`, () => {
      withSiblingLanes((a, b) => {
        const dirLen = putPath(b, PATH_PTR, "dir");
        expect(b.call("path_create_directory", 3, PATH_PTR, dirLen)).toBe(0);
        const dir = b.pathOpen(3, "dir", RIGHTS_ALL, RIGHTS_ALL);
        if (typeof dir === "number") throw new Error(`open failed: ${dir}`);
        const fromLen = putPath(b, PATH_PTR, "file");
        const toLen = putPath(b, SECOND_PATH_PTR, "moved");
        const kernelFd = kernelFdOf(b, side === "source" ? 3 : dir.fd);
        const restore = dropBeforeRequest(a, b, op.opcode, kernelFd, op[side]);
        expect(op.call(b, dir.fd, fromLen, toLen)).toBe(WASI_ENOTCAPABLE);
        expect(restore()).toBe(true);
        expect(fileExists(b, "file")).toBe(true);
        expect(fileExists(b, "dir/moved")).toBe(false);
      });
    });
  }
}

test("slot bookkeeping inside a grant scope is not checked against the scope's right", () => {
  withSiblingLanes((a, b) => {
    const scoped = b.pathOpen(3, "file", RIGHT_FD_READ, 0n);
    const other = b.pathOpen(3, "file", RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET, 0n);
    const closing = b.pathOpen(3, "file", RIGHT_FD_READ, 0n);
    if (typeof scoped === "number" || typeof other === "number" || typeof closing === "number") {
      throw new Error("open failed");
    }
    expect(b.fdstat(other.fd).errno).toBe(0);
    // A narrows `other`, so B's next use of it describes the slot again.
    narrowSlotGrant(a.fs.client, kernelFdOf(b, other.fd), RIGHT_FD_READ, 0n);
    const closingKernelFd = kernelFdOf(b, closing.fd);
    const entry = b.wasi.descriptors.get(scoped.fd)!;
    // `scoped` lacks fd_write, so any request checked against the scope is refused.
    b.wasi.descriptors.withGrantRight(entry, RIGHT_FD_WRITE, () => {
      expect(b.fdstat(other.fd)).toEqual({ errno: 0, base: RIGHT_FD_READ, inheriting: 0n });
      expect(b.call("fd_close", closing.fd)).toBe(0);
    });
    expect(b.fs.client.readSlot(closingKernelFd)).toBeUndefined();
  });
});

test("a kernel-backed open without an authority directory is refused", () => {
  withSiblingLanes((_a, b) => {
    const opened = b.pathOpen(3, "file", RIGHT_FD_READ, 0n);
    if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
    const file = b.wasi.descriptors.get(opened.fd)!.resource;
    const root = b.wasi.descriptors.get(3)!.resource;
    if (file.kind !== "file" || root.kind !== "directory") throw new Error("unexpected kinds");
    const grant = { base: RIGHT_FD_READ, inheriting: 0n };
    expect(() => openInode(b.wasi.descriptors, b.fs, file.handle, "file", 0, 0, grant)).toThrow(
      new FilesystemError(WASI_ENOTCAPABLE),
    );
    const authorized = { ...grant, authority: root.handle };
    expect(
      openInode(b.wasi.descriptors, b.fs, file.handle, "file", 0, 0, authorized),
    ).toBeGreaterThanOrEqual(0);
  });
});

test("reopening a held file for a new grant keeps the intent's append flag", () => {
  withSiblingLanes((_a, b) => {
    const opened = b.pathOpen(3, "file", RIGHT_FD_READ | RIGHT_FD_WRITE, 0n);
    if (typeof opened === "number") throw new Error(`open failed: ${opened}`);
    const file = b.wasi.descriptors.get(opened.fd)!.resource;
    const root = b.wasi.descriptors.get(3)!.resource;
    if (file.kind !== "file" || root.kind !== "directory") throw new Error("unexpected kinds");
    const grant = { base: RIGHT_FD_WRITE, inheriting: 0n, authority: root.handle };
    const reopened = b.fs.retain(file.handle, { access: "write", append: true, grant });
    try {
      expect(reopened).not.toBe(file.handle);
      expect((b.fs.getFileFlags(reopened) ?? 0) & FDFLAG_APPEND).toBe(FDFLAG_APPEND);
    } finally {
      b.fs.release(reopened);
    }
  });
});
