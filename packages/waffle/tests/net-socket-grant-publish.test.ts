import { expect, test } from "bun:test";
import { NetProtocol, NetType } from "../browser/net/endpoints.js";
import { NET_DOMAIN_INET4 } from "../browser/net/socket-lane-layout.js";
import { createRuntimeNetImports } from "../browser/worker/socket-abi.js";
import {
  KernelSocketStream,
  liveSlotIdentity,
  type KernelSocketClient,
  type KernelSocketStreamHost,
  type SocketDescriptorGrant,
} from "../browser/worker/socket-client.js";
import { EBADF, SUCCESS } from "../core/control/errno.js";
import { DescriptorTable } from "../core/descriptors.js";
import type { DescriptorControl, SlotCacheSnapshot } from "../core/filesystem.js";
import { SLOT_CLOSED } from "../core/slot-closed.js";
import { SLOT_GEN, SLOT_WORDS } from "../vfs/kernel/slot-table.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { createNetHarness } from "./fixtures/n1-socket-harness.js";

const OUT = 0;
const BUF = 64;
const BYTES = 8;

interface KernelSlot {
  readonly fd: number;
  readonly slotIncarnation: number;
}

interface Spy {
  /** The grant each `send` and `recv` reached the client with. */
  readonly grants: SocketDescriptorGrant[];
  /** The kernel socket the next `socket()` call returns. */
  next: KernelSlot | undefined;
}

/** A client that records the grant every send and receive carries. */
function spyClient(): { readonly spy: Spy; readonly client: KernelSocketClient } {
  const spy: Spy = { grants: [], next: undefined };
  const client = {
    pollNotify: new Int32Array(new SharedArrayBuffer(4)),
    socket: () => ({
      errno: SUCCESS,
      kernelFd: spy.next!.fd,
      slotIncarnation: spy.next!.slotIncarnation,
      cloexec: false,
      nonBlock: false,
    }),
    send: (grant: SocketDescriptorGrant, data: Uint8Array) => {
      spy.grants.push(grant);
      return { errno: SUCCESS, count: data.byteLength };
    },
    recv: (grant: SocketDescriptorGrant) => {
      spy.grants.push(grant);
      return { errno: SUCCESS, count: 0, length: 0, flags: 0, address: new Uint8Array(0) };
    },
  };
  return { spy, client: client as unknown as KernelSocketClient };
}

async function withSockets(
  run: (env: {
    readonly vfs: VfsRuntimeClient;
    readonly host: KernelSocketStreamHost;
    readonly spy: Spy;
    readonly client: KernelSocketClient;
    readonly net: ReturnType<typeof createRuntimeNetImports>;
    kernelSocket(): Promise<KernelSlot>;
    /** Open a guest socket over `slot` through the socket imports and return its guest fd. */
    guestSocket(slot: KernelSlot): number;
    /** Run `body` while a publish holds `fd`'s slot, as a concurrent republish leaves it. */
    held<T>(fd: number, body: () => T): T;
    /** The slot's identity as a stable read gives it. */
    identity(fd: number): { readonly descId: number; readonly slotIncarnation: number };
  }) => Promise<void>,
): Promise<void> {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const vfs = new VfsRuntimeClient(h.fs.connect(identity));
  try {
    const bridge = h.fs.socketKernelBridge();
    const ctx = await bridge.getProcessContext(identity.contextKey);
    const kernelSocket = async (): Promise<KernelSlot> => {
      const ep = h.sockets.createSocket(NET_DOMAIN_INET4, NetType.STREAM, NetProtocol.TCP);
      if ("error" in ep) throw new Error(`socket: ${ep.error}`);
      const [slot] = await bridge.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          { endpointId: ep.id, datagram: false, cloexec: false, nonBlock: false, rights: 0xffffn },
        ],
      });
      return slot!;
    };
    const cells = new Int32Array(identity.slotTable!);
    const held = <T>(fd: number, body: () => T): T => {
      const generation = fd * SLOT_WORDS + SLOT_GEN;
      const stable = Atomics.load(cells, generation);
      Atomics.store(cells, generation, stable + 1);
      try {
        return body();
      } finally {
        Atomics.store(cells, generation, stable);
      }
    };
    const slotIdentity = (fd: number) => {
      const slot = vfs.client.readSlot(fd)!;
      return { descId: slot.descId, slotIncarnation: slot.slotIncarnation };
    };
    const { spy, client } = spyClient();
    const memory = new WebAssembly.Memory({ initial: 1 });
    const descriptors = new DescriptorTable();
    descriptors.attachKernelControl(vfs.descriptorControl);
    const host = vfs as unknown as KernelSocketStreamHost;
    const net = createRuntimeNetImports({
      client,
      host,
      descriptors,
      memory: () => memory,
      checkActive: () => {},
    });
    const guestSocket = (slot: KernelSlot): number => {
      spy.next = slot;
      expect(net.socket!(NET_DOMAIN_INET4, NetType.STREAM, NetProtocol.TCP, OUT)).toBe(SUCCESS);
      return new DataView(memory.buffer).getUint32(OUT, true);
    };
    await run({
      vfs,
      host,
      spy,
      client,
      net,
      kernelSocket,
      guestSocket,
      held,
      identity: slotIdentity,
    });
  } finally {
    vfs.dispose();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  }
}

test("socket reads and writes keep their grant while a publish holds the slot", async () => {
  await withSockets(async (env) => {
    const { vfs, host, spy, client, net, kernelSocket, held, identity } = env;
    // A stream bound to its grant before the publish.
    const slot = await kernelSocket();
    const grant = { kernelFd: slot.fd, ...identity(slot.fd) };
    const handle = vfs.adoptKernelFd(slot.fd, "socket", slot.slotIncarnation);
    const stream = new KernelSocketStream(client, host, handle);
    held(slot.fd, () => {
      expect(stream.write([new Uint8Array(BYTES)])).toBe(BYTES);
      expect(stream.read([new Uint8Array(BYTES)])).toBe(0);
    });
    expect(spy.grants).toEqual([grant, grant]);

    // A stream first bound while the publish holds the slot binds the same grant.
    const late = held(slot.fd, () => new KernelSocketStream(client, host, handle));
    expect(late.write([new Uint8Array(BYTES)])).toBe(BYTES);
    expect(spy.grants.at(-1)).toEqual(grant);
    vfs.release(handle);

    // The socket imports check the same grant.
    const guestSlot = await kernelSocket();
    const guestFd = env.guestSocket(guestSlot);
    const guestGrant = { kernelFd: guestSlot.fd, ...identity(guestSlot.fd) };
    held(guestSlot.fd, () => {
      expect(net.send!(guestFd, BUF, BYTES, 0, OUT)).toBe(SUCCESS);
      expect(net.recv!(guestFd, BUF, BYTES, 0, OUT)).toBe(SUCCESS);
    });
    expect(spy.grants.slice(-2)).toEqual([guestGrant, guestGrant]);
  });
}, 30_000);

test("a slot closed or replaced before the held publish still fails with EBADF", async () => {
  await withSockets(async (env) => {
    const { vfs, host, spy, client, net, kernelSocket, held } = env;
    // Closed: the kernel cleared the slot; this binding still names it.
    const closed = await kernelSocket();
    const closedHandle = vfs.adoptKernelFd(closed.fd, "socket", closed.slotIncarnation);
    const closedStream = new KernelSocketStream(client, host, closedHandle);
    vfs.client.closeFdSync(closed.fd, closed.slotIncarnation);
    held(closed.fd, () => {
      expect(closedStream.write([new Uint8Array(BYTES)])).toBe(-EBADF);
      expect(closedStream.read([new Uint8Array(BYTES)])).toBe(-EBADF);
    });

    // Replaced: another socket was duplicated onto the descriptor.
    const replaced = await kernelSocket();
    const replacedHandle = vfs.adoptKernelFd(replaced.fd, "socket", replaced.slotIncarnation);
    const replacedStream = new KernelSocketStream(client, host, replacedHandle);
    const other = await kernelSocket();
    vfs.client.dup2Sync(other.fd, replaced.fd);
    held(replaced.fd, () => {
      expect(replacedStream.write([new Uint8Array(BYTES)])).toBe(-EBADF);
      expect(replacedStream.read([new Uint8Array(BYTES)])).toBe(-EBADF);
    });

    // The socket imports refuse a replaced descriptor the same way.
    const guestSlot = await kernelSocket();
    const guestFd = env.guestSocket(guestSlot);
    vfs.client.dup2Sync(other.fd, guestSlot.fd);
    held(guestSlot.fd, () => {
      expect(net.send!(guestFd, BUF, BYTES, 0, OUT)).toBe(EBADF);
      expect(net.recv!(guestFd, BUF, BYTES, 0, OUT)).toBe(EBADF);
    });
    expect(spy.grants).toEqual([]);
  });
}, 30_000);

test("only a slot mid-publish asks the kernel; other failed reads stay failed", () => {
  const live: SlotCacheSnapshot = {
    generation: 2,
    descId: 7,
    slotIncarnation: 3,
    cloexec: false,
    access: 0,
  };
  const described = { ...live, datagram: false, rightsBase: 0n, rightsInheriting: 0n };
  const control = (
    reads: readonly (SlotCacheSnapshot | typeof SLOT_CLOSED | undefined)[],
    generations: readonly (number | undefined)[],
  ) => {
    let read = 0;
    let sampled = 0;
    const calls = { describes: 0 };
    const fake = {
      readSlot: () => reads[Math.min(read++, reads.length - 1)],
      slotGeneration: () => generations[Math.min(sampled++, generations.length - 1)],
      describeGrant: () => {
        calls.describes++;
        return described;
      },
    } as unknown as DescriptorControl;
    return { fake, calls };
  };
  // A stable read never leaves the lane.
  const stable = control([live], [2]);
  expect(liveSlotIdentity(stable.fake, 0, 0)).toBe(live);
  expect(stable.calls.describes).toBe(0);
  // A closed slot fails without a kernel request.
  const closed = control([SLOT_CLOSED], [2]);
  expect(liveSlotIdentity(closed.fake, 0, 0)).toBeUndefined();
  expect(closed.calls.describes).toBe(0);
  // No slot table: the read stays failed.
  const unattached = control([undefined], [undefined]);
  expect(liveSlotIdentity(unattached.fake, 0, 0)).toBeUndefined();
  expect(unattached.calls.describes).toBe(0);
  // A read that failed with the slot at rest (a revoked lane) stays failed after one re-read.
  // Mid-publish, such a lane reaches the kernel, which throws `VfsOwnerLostError`.
  const revoked = control([undefined], [2]);
  expect(liveSlotIdentity(revoked.fake, 0, 0)).toBeUndefined();
  expect(revoked.calls.describes).toBe(0);
  // A publish that landed just after the read gave up: the re-read settles it.
  const landed = control([undefined, live], [2]);
  expect(liveSlotIdentity(landed.fake, 0, 0)).toBe(live);
  expect(landed.calls.describes).toBe(0);
  // The first publish landed, but the next opened while the re-read ran: the kernel answers.
  const republished = control([undefined, undefined], [2, 3]);
  expect(liveSlotIdentity(republished.fake, 0, 0)).toBe(described);
  expect(republished.calls.describes).toBe(1);
  // Mid-publish: the kernel's description answers.
  const publishing = control([undefined], [3]);
  expect(liveSlotIdentity(publishing.fake, 0, 0)).toBe(described);
  expect(publishing.calls.describes).toBe(1);
});
