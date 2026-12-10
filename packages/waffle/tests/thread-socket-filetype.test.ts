import { expect, test } from "bun:test";
import { ExecStaging } from "../browser/process-broker/exec-staging.js";
import {
  NET_DOMAIN_INET4,
  NET_TYPE_DGRAM,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js";
import { descriptorKernelFd } from "../core/descriptors.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { RIGHTS_ALL } from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import { FT_SOCKET, FT_SOCKET_DGRAM } from "../core/wasi/constants.js";
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { createWorkerProcessTransport, installWorkerBindings } from "../proc/worker-client.js";
import { WorkerPipeBroker } from "../proc/worker-pipes.js";
import { ThreadOp } from "../thread/protocol.js";
import { ThreadService } from "../thread/service.js";
import { SLOT_GEN, SLOT_WORDS } from "../vfs/kernel/slot-table.js";
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js";
import { createNetHarness, type SocketWorkerRig } from "./fixtures/n1-socket-harness.js";

const UDP_FD = 3;
const TCP_FD = 4;

/**
 * Run `body` while kernel slot `kernelFd` reads as a publish in progress: the odd generation a
 * writer leaves while it republishes the slot, which no seqlock read gets past.
 */
function whilePublishing<T>(slotTable: SharedArrayBuffer, kernelFd: number, body: () => T): T {
  const cells = new Int32Array(slotTable);
  const word = kernelFd * SLOT_WORDS + SLOT_GEN;
  const stable = Atomics.load(cells, word);
  Atomics.store(cells, word, stable + 1);
  try {
    return body();
  } finally {
    Atomics.store(cells, word, stable);
  }
}

/** Open a socket in `rig` through runtime_net and return its kernel fd. */
async function openSocket(rig: SocketWorkerRig, type: number) {
  const opened = await rig.call<{ errno: number; fd: number }>({
    op: "socket",
    domain: NET_DOMAIN_INET4,
    type,
    protocol: 0,
  });
  expect(opened.errno).toBe(0);
  const fdstat = await rig.call<{ errno: number; filetype: number }>({
    op: "wasiFdstatGet",
    fd: opened.fd,
  });
  const kernel = await rig.call<{ kernelFd: number; slotIncarnation: number }>({
    op: "kernelFdOf",
    fd: opened.fd,
  });
  return { filetype: fdstat.filetype, ...kernel };
}

test("a thread service reports SOCKET_DGRAM for an inherited UDP socket", async () => {
  const h = await createNetHarness();
  const allocator = new ProcessIdentityAllocator();
  const codec = createFilesystemDescriptorCodec(undefined);
  const staging = new ExecStaging(h.fs, new WorkerPipeBroker(), { discard: () => codec });
  // The successor's bindings name each staged socket, so each clone lands at its child number.
  const bindings = [UDP_FD, TCP_FD].map((fd, reference) => ({
    fd,
    reference,
    rightsBase: RIGHTS_ALL,
    rightsInheriting: 0n,
  }));
  const successor = {
    ...createWorkerProcessTransport({ identity: allocator.buffer, capacity: 8 }),
    bindings,
  };
  let staged = false;
  try {
    // The parent creates both sockets after it launched, through the socket router.
    const parent = await h.spawnWorker();
    const udp = await openSocket(parent, NET_TYPE_DGRAM);
    const tcp = await openSocket(parent, NET_TYPE_STREAM);
    expect([udp.filetype, tcp.filetype]).toEqual([FT_SOCKET_DGRAM, FT_SOCKET]);

    // The page clones them into the successor and rebuilds each token as `{ kind, kernelFd }`.
    const source = {
      ...createWorkerProcessTransport({ identity: allocator.buffer, capacity: 8 }),
      data: { filesystem: parent.identity },
    };
    const exported = [udp, tcp].map(({ kernelFd, slotIncarnation }) => ({
      kind: "socket",
      kernelFd,
      slotIncarnation,
    }));
    const { resources } = await staging.stage(successor, source, exported, () => true);
    staged = true;
    expect(resources).toEqual([
      { kind: "socket", kernelFd: expect.any(Number) },
      { kind: "socket", kernelFd: expect.any(Number) },
    ]);

    // The thread service imports them as its worker does: a filesystem codec, no socket lane.
    const child = (successor.data as { readonly filesystem: VfsIdentity }).filesystem;
    const fs = new VfsRuntimeClient(h.fs.connect(child));
    const wasi = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: {},
      stdio: { 0: null, 1: null, 2: null },
      stdout() {},
      stderr() {},
      sleep() {
        throw new Error("thread service cannot block");
      },
    });
    const [udpKernelFd] = resources.map((token) => (token as { kernelFd: number }).kernelFd);
    const slotTable = child.slotTable!;
    try {
      // A publish holds the UDP slot through the import, so its type comes from the kernel.
      whilePublishing(slotTable, udpKernelFd!, () =>
        installWorkerBindings(
          { ...successor, resources },
          wasi.descriptors,
          createFilesystemDescriptorCodec(fs),
        ),
      );
      const service = new ThreadService({
        directory: "thread-socket-filetype",
        pid: child.contextKey,
        memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
        filesystem: fs,
        descriptors: wasi.descriptors,
      });
      let sequence = 0;
      const ask = (kind: typeof ThreadOp.FdStat | typeof ThreadOp.Stat, fd: number) =>
        service.submit(
          {
            thread: { directory: "thread-socket-filetype", pid: child.contextKey, tid: 1 },
            sequence: ++sequence,
          },
          { kind, fd },
        );
      const cases = [
        [UDP_FD, FT_SOCKET_DGRAM],
        [TCP_FD, FT_SOCKET],
      ] as const;
      for (const [fd, filetype] of cases) {
        expect(await ask(ThreadOp.FdStat, fd)).toMatchObject({ kind: "ok", value: { filetype } });
        expect(await ask(ThreadOp.Stat, fd)).toEqual({ kind: "ok", value: { stream: filetype } });
      }

      // A status-only republish (O_NONBLOCK) leaves the type alone, and so does a read that
      // lands inside a publish window.
      const udpStream = wasi.descriptors.get(UDP_FD)!.resource;
      if (udpStream.kind !== "socket" || udpStream.kernelHandle === undefined)
        throw new Error("the UDP descriptor is not a kernel socket");
      // Staging cloned the socket at the child's number.
      const liveUdpFd = descriptorKernelFd(wasi.descriptors.get(UDP_FD)!)!;
      expect(liveUdpFd).toBe(UDP_FD);
      const before = fs.client.slotGeneration(liveUdpFd);
      expect(fs.setFileFlags(udpStream.kernelHandle, FDFLAG_NONBLOCK)).toBe(0);
      expect(fs.client.slotGeneration(liveUdpFd)).not.toBe(before);
      const dgram = { kind: "ok", value: { filetype: FT_SOCKET_DGRAM } };
      expect(await ask(ThreadOp.FdStat, UDP_FD)).toMatchObject(dgram);
      const held = whilePublishing(slotTable, liveUdpFd, () => [
        ask(ThreadOp.FdStat, UDP_FD),
        ask(ThreadOp.Stat, UDP_FD),
      ]);
      expect(await held[0]).toMatchObject(dgram);
      expect(await held[1]).toEqual({ kind: "ok", value: { stream: FT_SOCKET_DGRAM } });
    } finally {
      wasi.descriptors.dispose();
      fs.dispose();
    }
  } finally {
    if (staged) await staging.discard(successor);
    await h.dispose();
  }
}, 30_000);
