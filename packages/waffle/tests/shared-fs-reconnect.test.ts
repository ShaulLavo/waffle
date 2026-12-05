import { expect, test } from "bun:test";
import { SharedFilesystem } from "../browser/shared-fs.js";
import { isVfsIdentityRevoked, type VfsConnection } from "../vfs/runtime-bridge.js";
import { VfsGuestClient } from "../vfs/transport/index.js";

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
  });
}

async function withFilesystem(body: (filesystem: SharedFilesystem) => Promise<void>) {
  const filesystem = new SharedFilesystem({ storage: "memory" });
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
    // The first client is done: it issues nothing more once the identity reconnects.
    const second = guestOf(filesystem.connect(identity));
    try {
      const stat = await hangCap(second.stat("/reconnect"), "second client's first stat");
      expect(stat.kind).toBe("directory");
      expect(isVfsIdentityRevoked(identity)).toBe(false);
    } finally {
      second.close();
      first.close();
    }
  });
}, 15_000);

test("reconnecting while the previous client has a read parked hands the lane to the new client", async () => {
  await withFilesystem(async (filesystem) => {
    const identity = filesystem.createIdentity();
    const first = guestOf(filesystem.connect(identity));
    const [reader, writer] = await hangCap(first.pipe(), "first client's pipe");
    // The previous client is abandoned with this read parked; it never settles.
    void first.readv(reader, [new Uint8Array(8)]).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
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
      first.close();
    }
  });
}, 15_000);
