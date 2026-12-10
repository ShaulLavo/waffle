import { expect, test } from "bun:test";
import { NetProtocol, NetType } from "../browser/net/endpoints.js";
import { NET_DATAGRAM_MAX, NET_DOMAIN_INET4 } from "../browser/net/socket-lane-layout.js";
import { createRuntimeNetImports } from "../browser/worker/socket-abi.js";
import {
  KernelSocketStream,
  type KernelSocketClient,
  type KernelSocketStreamHost,
} from "../browser/worker/socket-client.js";
import { EMSGSIZE, SUCCESS } from "../core/control/errno.js";
import { DescriptorTable } from "../core/descriptors.js";
import { FT_SOCKET_DGRAM } from "../core/wasi/constants.js";
import { SLOT_GEN, SLOT_WORDS } from "../vfs/kernel/slot-table.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { createNetHarness } from "./fixtures/n1-socket-harness.js";

const OUT = 0;
const OUT_FLAGS = 4;
const BUF = 64;
/** One byte more than any datagram: a stream moves it whole, a datagram socket refuses it. */
const SPAN = NET_DATAGRAM_MAX + 1;
const HALF = Math.ceil(SPAN / 2);

interface Spy {
  readonly sent: number[];
  readonly staged: number[];
  /** The kernel socket the next `socket()` call returns. */
  next: { fd: number; slotIncarnation: number } | undefined;
}

/** A client that records the bytes handed to `send` and the receive staging it is given. */
function spyClient(): { readonly spy: Spy; readonly client: KernelSocketClient } {
  const spy: Spy = { sent: [], staged: [], next: undefined };
  const client = {
    pollNotify: new Int32Array(new SharedArrayBuffer(4)),
    socket: () => ({
      errno: SUCCESS,
      kernelFd: spy.next!.fd,
      slotIncarnation: spy.next!.slotIncarnation,
      cloexec: false,
      nonBlock: false,
    }),
    send: (_grant: unknown, data: Uint8Array) => {
      spy.sent.push(data.byteLength);
      return { errno: SUCCESS, count: data.byteLength };
    },
    recv: (_grant: unknown, out: Uint8Array) => {
      spy.staged.push(out.byteLength);
      return { errno: SUCCESS, count: 0, length: 0, flags: 0, address: new Uint8Array(0) };
    },
  };
  return { spy, client: client as unknown as KernelSocketClient };
}

test("datagram staging is bounded before any copy, while streams move whole spans", async () => {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const vfs = new VfsRuntimeClient(h.fs.connect(identity));
  try {
    const bridge = h.fs.socketKernelBridge();
    const ctx = await bridge.getProcessContext(identity.contextKey);
    const kernelSocket = async (type: number, protocol: number) => {
      const ep = h.sockets.createSocket(NET_DOMAIN_INET4, type, protocol);
      if ("error" in ep) throw new Error(`socket: ${ep.error}`);
      const [slot] = await bridge.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: ep.id,
            datagram: ep.datagram !== undefined,
            cloexec: false,
            nonBlock: false,
            rights: 0xffffn,
          },
        ],
      });
      return slot!;
    };
    const { spy, client } = spyClient();
    const memory = new WebAssembly.Memory({ initial: 4 });
    const view = new DataView(memory.buffer);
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
    const open = async (type: number, protocol: number): Promise<number> => {
      spy.next = await kernelSocket(type, protocol);
      expect(net.socket!(NET_DOMAIN_INET4, type, protocol, OUT)).toBe(SUCCESS);
      return view.getUint32(OUT, true);
    };

    const udp = await open(NetType.DGRAM, NetProtocol.UDP);
    expect(net.sendto!(udp, BUF, SPAN, 0, 0, 0, OUT)).toBe(EMSGSIZE);
    expect(net.send!(udp, BUF, SPAN, 0, OUT)).toBe(EMSGSIZE);
    expect(spy.sent).toEqual([]);
    expect(net.send!(udp, BUF, NET_DATAGRAM_MAX, 0, OUT)).toBe(SUCCESS);
    expect(net.recvfrom!(udp, BUF, SPAN, 0, 0, 0, OUT, OUT_FLAGS)).toBe(SUCCESS);
    expect(net.recv!(udp, BUF, SPAN, 0, OUT)).toBe(SUCCESS);
    expect(spy.sent).toEqual([NET_DATAGRAM_MAX]);
    expect(spy.staged).toEqual([NET_DATAGRAM_MAX, NET_DATAGRAM_MAX]);

    const tcp = await open(NetType.STREAM, NetProtocol.TCP);
    expect(net.send!(tcp, BUF, SPAN, 0, OUT)).toBe(SUCCESS);
    expect(net.recv!(tcp, BUF, SPAN, 0, OUT)).toBe(SUCCESS);
    expect(spy.sent.at(-1)).toBe(SPAN);
    expect(spy.staged.at(-1)).toBe(SPAN);

    // An inherited datagram socket reads its type from its kernel slot, then bounds its vectors.
    // The spy client has no getsockopt, so a type query to the owner would throw.
    const inherited = await kernelSocket(NetType.DGRAM, NetProtocol.UDP);
    const handle = vfs.adoptKernelFd(inherited.fd, "socket", inherited.slotIncarnation);
    const stream = new KernelSocketStream(client, host, handle);
    const vectors = () => [new Uint8Array(HALF), new Uint8Array(HALF)];
    // The first type read lands while a publish holds the slot, so it asks the kernel instead.
    const cells = new Int32Array(identity.slotTable!);
    const generation = inherited.fd * SLOT_WORDS + SLOT_GEN;
    const stable = Atomics.load(cells, generation);
    Atomics.store(cells, generation, stable + 1);
    try {
      expect(stream.filetype()).toBe(FT_SOCKET_DGRAM);
    } finally {
      Atomics.store(cells, generation, stable);
    }
    expect(stream.write(vectors())).toBe(-EMSGSIZE);
    expect(spy.sent.at(-1)).toBe(SPAN);
    expect(stream.read(vectors())).toBe(0);
    expect(spy.staged.at(-1)).toBe(NET_DATAGRAM_MAX);
    expect(stream.filetype()).toBe(FT_SOCKET_DGRAM);
    vfs.release(handle);
  } finally {
    vfs.dispose();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  }
}, 30_000);
