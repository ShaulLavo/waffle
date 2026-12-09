import { expect, test } from "bun:test";
import { SharedFilesystem, type SharedFilesystemOptions } from "../browser/shared-fs.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  isVfsIdentityRevoked,
  laneTargetGeneration,
  type VfsConnection,
} from "../vfs/runtime-bridge.js";
import {
  DoorbellState,
  LaneState,
  VfsGuestClient,
  VfsOpcode,
  WORD_ATTACH_GENERATION,
  WORD_DOORBELL_STATE,
  WORD_GUEST_FRAME_SEQ,
  WORD_REQUEST_INCARNATION,
  WORD_STATE,
} from "../vfs/transport/index.js";
import {
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_OPCODE,
  WORD_TARGET_GENERATION,
  storeI64,
} from "../vfs/transport/lane-layout.js";

/** Fail with `label` if `promise` has not settled within `ms`, instead of a bare test timeout. */
function hangCap<T>(promise: Promise<T>, label: string, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hang cap (${ms} ms): ${label}`)), ms);
  });
  return Promise.race([promise, capped]).finally(() => clearTimeout(timer));
}

function guestOf(connection: VfsConnection, onAttachReady?: () => void): VfsGuestClient {
  return new VfsGuestClient({
    laneId: connection.laneId,
    sab: connection.sab,
    doorbellPort: connection.port,
    ownerEpoch: connection.ownerEpoch,
    caller: connection.caller,
    attachGeneration: connection.attachGeneration,
    onAttachReady,
  });
}

/** A guest that queues its own cancel the moment it finds generation 2 attached, before it publishes. */
function guestCancellingAtReattach(connection: VfsConnection, ctrl: Int32Array) {
  const queued = { cancel: false };
  const client: VfsGuestClient = guestOf(connection, () => {
    if (queued.cancel || Atomics.load(ctrl, WORD_ATTACH_GENERATION) !== 2) return;
    queued.cancel = true;
    queueMicrotask(() => client.requestCancel());
  });
  return { client, queued };
}

async function waitForLaneState(sab: SharedArrayBuffer, expected: number): Promise<void> {
  const ctrl = new Int32Array(sab, 0, 64);
  while (Atomics.load(ctrl, WORD_STATE) !== expected) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Publish one blocking exclusive flock directly on the lane without a guest JS reply waiter. */
function publishParkedFlock(
  sab: SharedArrayBuffer,
  port: MessagePort,
  incarnation: number,
  fd: number,
): void {
  const ctrl = new Int32Array(sab, 0, 64);
  const words: readonly (readonly [number, number])[] = [
    [WORD_OPCODE, VfsOpcode.FLOCK],
    [WORD_FLAGS, 0],
    [WORD_FRAME_LEN, 0],
    [WORD_AUX_LEN, 0],
    [WORD_CANCEL, 0],
    [WORD_GUEST_FRAME_SEQ, 0],
    [WORD_REQUEST_INCARNATION, incarnation],
  ];
  for (const [word, value] of words) Atomics.store(ctrl, word, value);
  storeI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI, BigInt(fd));
  storeI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI, 2n); // exclusive
  storeI64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI, 0n);
  Atomics.store(ctrl, WORD_STATE, LaneState.REQUEST_READY);
  const prev = Atomics.compareExchange(
    ctrl,
    WORD_DOORBELL_STATE,
    DoorbellState.IDLE,
    DoorbellState.SCHEDULED,
  );
  if (prev === DoorbellState.IDLE && Atomics.notify(ctrl, WORD_DOORBELL_STATE, 1) === 0) {
    port.postMessage(0);
  }
}

interface HeldAttachMessage {
  readonly message: unknown;
  readonly transfer: Transferable[];
}

function createHeldAttachWorker() {
  const real = new Worker(new URL("../browser/fs-worker.ts", import.meta.url), {
    type: "module",
    name: "waffle-fs-held-attach",
  });
  let holdNext = false;
  let heldEntry: HeldAttachMessage | undefined;
  let heldSignal = Promise.withResolvers<void>();
  const proxy = {
    get onmessage() {
      return real.onmessage;
    },
    set onmessage(handler: Worker["onmessage"]) {
      real.onmessage = handler;
    },
    get onerror() {
      return real.onerror;
    },
    set onerror(handler: Worker["onerror"]) {
      real.onerror = handler;
    },
    get onmessageerror() {
      return real.onmessageerror;
    },
    set onmessageerror(handler: Worker["onmessageerror"]) {
      real.onmessageerror = handler;
    },
    postMessage(message: unknown, transfer?: Transferable[]) {
      const typed = message as { readonly type?: string } | null;
      if (holdNext && typed?.type === "attachLane") {
        holdNext = false;
        heldEntry = { message, transfer: transfer ?? [] };
        heldSignal.resolve();
        return;
      }
      if (transfer) real.postMessage(message, transfer);
      else real.postMessage(message);
    },
    terminate() {
      heldEntry = undefined;
      real.terminate();
    },
  };
  return {
    worker: () => proxy as unknown as Worker,
    holdNextAttach() {
      holdNext = true;
      heldEntry = undefined;
      heldSignal = Promise.withResolvers<void>();
      return heldSignal.promise;
    },
    releaseAttach() {
      const entry = heldEntry;
      if (!entry) return;
      heldEntry = undefined;
      real.postMessage(entry.message, entry.transfer);
    },
  };
}

async function withFilesystem(
  body: (filesystem: SharedFilesystem) => Promise<void>,
  options: SharedFilesystemOptions = { storage: "memory" },
) {
  const filesystem = new SharedFilesystem(options);
  await filesystem.ready();
  let failure: unknown;
  try {
    await body(filesystem);
  } catch (error) {
    failure = error;
  }
  // A failed run can leave a request parked, so disposal is capped too; the body's failure wins.
  await hangCap(filesystem.dispose(), "filesystem dispose").catch((error: unknown) => {
    failure ??= error;
  });
  if (failure !== undefined) throw failure;
}

// Each attach message reaches the kernel Worker as a newly cloned SharedArrayBuffer object,
// so these run through the real Worker rather than re-registering one buffer in-realm.
test("reconnecting an idle identity keeps it and serves the new client from incarnation 1", async () => {
  await withFilesystem(async (filesystem) => {
    const identity = filesystem.createIdentity();
    const first = guestOf(filesystem.connect(identity));
    await hangCap(first.mkdir("/reconnect", 0o755), "first client's mkdir");
    await hangCap(first.stat("/reconnect"), "first client's stat");
    first.close();
    const second = guestOf(filesystem.connect(identity));
    try {
      const stat = await hangCap(second.stat("/reconnect"), "second client's first stat");
      expect(stat.kind).toBe("directory");
      expect(isVfsIdentityRevoked(identity)).toBe(false);
    } finally {
      second.close();
    }
  });
}, 15_000);

test("reconnecting while the previous client has a read parked hands the lane to the new client", async () => {
  await withFilesystem(async (filesystem) => {
    const identity = filesystem.createIdentity();
    const firstConn = filesystem.connect(identity);
    const first = guestOf(firstConn);
    const holder = await hangCap(
      first.open("/parked-lock", { access: "readwrite", create: true }),
      "first client's lock holder",
    );
    const waiter = await hangCap(
      first.open("/parked-lock", { access: "readwrite" }),
      "first client's lock waiter",
    );
    await hangCap(first.flock(holder, "exclusive"), "first client's flock");
    const ctrl = new Int32Array(identity.sab, 0, 64);
    // Park a blocking flock in the kernel without a live guest JS waiter, then close and reconnect.
    publishParkedFlock(
      identity.sab,
      firstConn.port,
      Atomics.load(ctrl, WORD_REQUEST_INCARNATION) + 1,
      waiter,
    );
    await hangCap(waitForLaneState(identity.sab, LaneState.IN_PROGRESS), "parked flock claimed");
    first.close();
    const second = guestOf(filesystem.connect(identity));
    try {
      expect((await hangCap(second.stat("/"), "second client's stat")).kind).toBe("directory");
      const bytes = new TextEncoder().encode("xy");
      expect(await hangCap(second.writev(holder, [bytes]), "second client's write")).toBe(2);
      const buffer = new Uint8Array(8);
      expect(await hangCap(second.readv(waiter, [buffer], 0n), "second client's read")).toBe(2);
      expect(new TextDecoder().decode(buffer.subarray(0, 2))).toBe("xy");
      expect(isVfsIdentityRevoked(identity)).toBe(false);
    } finally {
      second.close();
    }
  });
}, 15_000);

test("replacement client cannot publish or ring the lane before the Worker acknowledges attach", async () => {
  const held = createHeldAttachWorker();
  await withFilesystem(
    async (filesystem) => {
      const identity = filesystem.createIdentity();
      const ctrl = new Int32Array(identity.sab, 0, 64);
      const first = guestOf(filesystem.connect(identity));
      await hangCap(first.mkdir("/held", 0o755), "first client's mkdir");
      await hangCap(first.stat("/held"), "first client's stat");
      first.close();

      const attachHeld = held.holdNextAttach();
      const second = guestOf(filesystem.connect(identity));
      let settled = false;
      try {
        await hangCap(attachHeld, "reconnect attach intercepted");
        const secondStat = second.stat("/held").finally(() => {
          settled = true;
        });
        // Cross the real Worker twice while attach is held: an early publish would be stolen by
        // the old atomic doorbell waiter and fail with EINVAL (22).
        expect((await hangCap(filesystem.stat("/held"), "host stat while attach held"))?.kind).toBe(
          "dir",
        );
        expect(
          (await hangCap(filesystem.stat("/"), "host root stat while attach held"))?.kind,
        ).toBe("dir");
        expect(settled).toBe(false);
        expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IDLE);
        expect(Atomics.load(ctrl, WORD_DOORBELL_STATE)).toBe(DoorbellState.IDLE);
        expect(Atomics.load(ctrl, WORD_REQUEST_INCARNATION)).toBe(2);
        expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).toBe(1);

        held.releaseAttach();
        const stat = await hangCap(secondStat, "second client's stat after attach ack");
        expect(stat.kind).toBe("directory");
        expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).toBe(2);
        expect(isVfsIdentityRevoked(identity)).toBe(false);
      } finally {
        held.releaseAttach();
        second.close();
      }
    },
    { storage: "memory", worker: held.worker },
  );
}, 15_000);

test("already-attached async client cancels a read started in the same turn with EINTR", async () => {
  await withFilesystem(async (filesystem) => {
    const identity = filesystem.createIdentity();
    const guest = guestOf(filesystem.connect(identity));
    try {
      const holder = await hangCap(
        guest.open("/cancel-lock", { access: "readwrite", create: true }),
        "lock holder setup",
      );
      const waiter = await hangCap(
        guest.open("/cancel-lock", { access: "readwrite" }),
        "lock waiter setup",
      );
      await hangCap(guest.flock(holder, "exclusive"), "acquire exclusive flock");
      const pendingLock = guest.flock(waiter, "exclusive");
      guest.requestCancel();
      const error = await hangCap(
        pendingLock.then(
          () => undefined,
          (err: unknown) => err,
        ),
        "same-turn cancelled flock",
      );
      expect(error).toBeInstanceOf(VfsErrnoError);
      expect((error as VfsErrnoError).errno).toBe(Errno.EINTR);
      expect((await hangCap(guest.stat("/"), "stat after cancel")).kind).toBe("directory");
    } finally {
      guest.close();
    }
  });
}, 15_000);

test("requestCancel while waiting on a held attach fails locally with EINTR without touching the lane", async () => {
  const held = createHeldAttachWorker();
  await withFilesystem(
    async (filesystem) => {
      const identity = filesystem.createIdentity();
      const ctrl = new Int32Array(identity.sab, 0, 64);
      const first = guestOf(filesystem.connect(identity));
      await hangCap(first.mkdir("/cancel-held", 0o755), "first client's mkdir");
      first.close();

      const attachHeld = held.holdNextAttach();
      const second = guestOf(filesystem.connect(identity));
      try {
        await hangCap(attachHeld, "reconnect attach intercepted");
        const pending = second.stat("/cancel-held");
        second.requestCancel();
        const error = await hangCap(
          pending.then(
            () => undefined,
            (err: unknown) => err,
          ),
          "cancel while awaiting held attach",
        );
        expect(error).toBeInstanceOf(VfsErrnoError);
        expect((error as VfsErrnoError).errno).toBe(Errno.EINTR);
        expect(Atomics.load(ctrl, WORD_CANCEL)).toBe(0);
        expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IDLE);
        expect(Atomics.load(ctrl, WORD_DOORBELL_STATE)).toBe(DoorbellState.IDLE);
        expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).toBe(1);

        held.releaseAttach();
        const stat = await hangCap(second.stat("/cancel-held"), "stat after attach ack");
        expect(stat.kind).toBe("directory");
        expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).toBe(2);
      } finally {
        held.releaseAttach();
        second.close();
      }
    },
    { storage: "memory", worker: held.worker },
  );
}, 15_000);

test("requestCancel queued between attach acknowledgement and first publication cancels with EINTR", async () => {
  const held = createHeldAttachWorker();
  await withFilesystem(
    async (filesystem) => {
      const identity = filesystem.createIdentity();
      const ctrl = new Int32Array(identity.sab, 0, 64);
      const first = guestOf(filesystem.connect(identity));
      const holder = await hangCap(
        first.open("/mid-handoff-lock", { access: "readwrite", create: true }),
        "lock holder setup",
      );
      const waiter = await hangCap(
        first.open("/mid-handoff-lock", { access: "readwrite" }),
        "lock waiter setup",
      );
      await hangCap(first.flock(holder, "exclusive"), "acquire exclusive flock");
      first.close();

      const attachHeld = held.holdNextAttach();
      const { client: second, queued } = guestCancellingAtReattach(
        filesystem.connect(identity),
        ctrl,
      );
      try {
        await hangCap(attachHeld, "reconnect attach intercepted");

        const pendingLock = second.flock(waiter, "exclusive").then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        held.releaseAttach();
        const outcome = await hangCap(pendingLock, "cancel between attach ack and publish");
        expect(queued.cancel).toBe(true);
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(outcome.error).toBeInstanceOf(VfsErrnoError);
          expect((outcome.error as VfsErrnoError).errno).toBe(Errno.EINTR);
        }
        expect(Atomics.load(ctrl, WORD_CANCEL)).toBe(0);
        expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IDLE);
        expect((await hangCap(second.stat("/"), "stat after mid-handoff cancel")).kind).toBe(
          "directory",
        );
        expect(
          await hangCap(
            second.writev(holder, [new TextEncoder().encode("z")]),
            "write after cancel",
          ),
        ).toBe(1);
      } finally {
        held.releaseAttach();
        second.close();
      }
    },
    { storage: "memory", worker: held.worker },
  );
}, 15_000);

async function verifyHeldRollover(
  filesystem: SharedFilesystem,
  held: ReturnType<typeof createHeldAttachWorker>,
  identity: ReturnType<SharedFilesystem["createIdentity"]>,
  seed: number,
  expectedNext: number,
  label: string,
): Promise<void> {
  const ctrl = new Int32Array(identity.sab, 0, 64);
  Atomics.store(ctrl, WORD_ATTACH_GENERATION, seed);
  Atomics.store(ctrl, WORD_TARGET_GENERATION, seed);
  const attachHeld = held.holdNextAttach();
  const conn = filesystem.connect(identity);
  const replacement = guestOf(conn);
  try {
    await hangCap(attachHeld, `${label} attach intercepted`);
    expect(conn.attachGeneration).toBe(expectedNext);
    expect(laneTargetGeneration(identity.sab)).toBe(expectedNext);
    let settled = false;
    const pendingStat = replacement.stat("/rollover").then(
      (value) => {
        settled = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settled = true;
        return { ok: false as const, error };
      },
    );
    expect(
      (await hangCap(filesystem.stat("/rollover"), `${label} host stat while held`))?.kind,
    ).toBe("dir");
    expect(settled).toBe(false);
    expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IDLE);
    expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).toBe(seed);

    held.releaseAttach();
    const outcome = await hangCap(pendingStat, `${label} replacement stat`);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw outcome.error;
    expect(outcome.value.kind).toBe("directory");
    expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).toBe(expectedNext);
  } finally {
    held.releaseAttach();
    replacement.close();
  }
}

test("reconnecting across signed Int32 generation rollover (0x7fff_ffff -> -0x8000_0000 and -1 -> 1) succeeds", async () => {
  const held = createHeldAttachWorker();
  await withFilesystem(
    async (filesystem) => {
      const identity = filesystem.createIdentity();
      const first = guestOf(filesystem.connect(identity));
      await hangCap(first.mkdir("/rollover", 0o755), "first client's mkdir");
      first.close();

      await verifyHeldRollover(
        filesystem,
        held,
        identity,
        0x7fff_ffff,
        -0x8000_0000,
        "0x7fff_ffff -> -0x8000_0000",
      );
      await verifyHeldRollover(filesystem, held, identity, -1, 1, "-1 -> 1");
    },
    { storage: "memory", worker: held.worker },
  );
}, 15_000);
