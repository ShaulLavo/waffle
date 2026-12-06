import { expect, test } from "bun:test";
import { SharedFilesystem, type SharedFilesystemOptions } from "../browser/shared-fs.js";
import { isVfsIdentityRevoked, type VfsConnection } from "../vfs/runtime-bridge.js";
import {
  DoorbellState,
  LaneState,
  VfsGuestClient,
  WORD_ATTACH_GENERATION,
  WORD_DOORBELL_STATE,
  WORD_REQUEST_INCARNATION,
  WORD_STATE,
} from "../vfs/transport/index.js";

/** Fail with `label` if `promise` has not settled within `ms`, instead of a bare test timeout. */
function hangCap<T>(promise: Promise<T>, label: string, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hang cap (${ms} ms): ${label}`)), ms);
  });
  return Promise.race([promise, capped]).finally(() => clearTimeout(timer));
}

function guestOf(connection: VfsConnection): VfsGuestClient {
  return new VfsGuestClient({
    laneId: connection.laneId,
    sab: connection.sab,
    doorbellPort: connection.port,
    ownerEpoch: connection.ownerEpoch,
    caller: connection.caller,
    attachGeneration: connection.attachGeneration,
  });
}

async function waitForLaneState(sab: SharedArrayBuffer, expected: number): Promise<void> {
  const ctrl = new Int32Array(sab, 0, 64);
  while (Atomics.load(ctrl, WORD_STATE) !== expected) {
    await new Promise((resolve) => setTimeout(resolve, 1));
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
    const first = guestOf(filesystem.connect(identity));
    const [reader, writer] = await hangCap(first.pipe(), "first client's pipe");
    // Park a blocking pipe read in the kernel, then drop the old client before reconnecting.
    void first.readv(reader, [new Uint8Array(8)]).catch(() => {});
    await hangCap(waitForLaneState(identity.sab, LaneState.IN_PROGRESS), "parked read claimed");
    first.close();
    const second = guestOf(filesystem.connect(identity));
    try {
      expect((await hangCap(second.stat("/"), "second client's stat")).kind).toBe("directory");
      const bytes = new TextEncoder().encode("xy");
      expect(await hangCap(second.writev(writer, [bytes]), "second client's write")).toBe(2);
      const buffer = new Uint8Array(8);
      expect(await hangCap(second.readv(reader, [buffer]), "second client's read")).toBe(2);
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
