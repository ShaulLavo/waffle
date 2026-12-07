import { initialPreopens } from "../../browser/worker/stdio.js";
import { OpenDescription } from "../../core/descriptors.js";
import { installLibcProfile } from "../../core/wasi/libc-profile.js";
import { wasiRooted } from "../../core/wasi/constants.js";
import { Wasi } from "../../core/wasi.js";
import { joinSpawnResources, type CommittedResource } from "../../proc/owner/attachment.js";
import {
  installWorkerBindings,
  type WorkerDescriptorCodec,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import { VfsGuestClient } from "../../vfs/transport/guest-client.js";
import type { CallerContext } from "../../vfs/types.js";
import { VfsWasiFileSystem } from "../../vfs/wasi/adapter.js";

const minimalWasm = new WebAssembly.Module(
  Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 7, 19, 2, 6, 109,
    101, 109, 111, 114, 121, 2, 0, 6, 95, 115, 116, 97, 114, 116, 0, 0, 10, 4, 1, 2, 0, 11,
  ]),
);

let activeWasi: Wasi | undefined;
let activeClient: VfsGuestClient | undefined;

self.onmessage = (ev: MessageEvent) => {
  const data = ev.data as
    | {
        readonly type: "bootstrap";
        readonly laneId: number;
        readonly sab: SharedArrayBuffer;
        readonly slotSab: SharedArrayBuffer;
        readonly ownerEpoch: number;
        readonly caller: CallerContext;
        readonly transport: WorkerProcessTransport;
      }
    | { readonly type: "dispose" };

  if (data.type === "dispose") {
    activeWasi?.descriptors.dispose();
    activeClient?.close();
    activeWasi = undefined;
    activeClient = undefined;
    self.postMessage({ type: "disposed" });
    return;
  }

  const port = ev.ports[0]!;
  const guestClient = new VfsGuestClient({
    laneId: data.laneId,
    sab: data.sab,
    doorbellPort: port,
    ownerEpoch: data.ownerEpoch,
    caller: data.caller,
    slotTable: data.slotSab,
  });
  const adapter = new VfsWasiFileSystem(guestClient);
  const wasi = new Wasi({
    fs: adapter,
    args: ["child"],
    env: {},
    preopens: initialPreopens(data.transport),
    stdio: { 0: null, 1: null, 2: null },
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  installLibcProfile(wasi);
  const vfsCodec: WorkerDescriptorCodec = {
    export: () => {
      throw new Error("unused");
    },
    import: (token) => {
      const t = token as { resource: "file" | "directory"; kernelFd: number };
      const handle = adapter.adoptKernelFd(t.kernelFd, t.resource);
      const resource =
        t.resource === "directory"
          ? ({ kind: "directory", handle } as const)
          : ({ kind: "file", handle, append: false } as const);
      return new OpenDescription(resource, () => adapter.release(handle));
    },
    discard: () => {},
  };
  const joined = joinSpawnResources(
    data.transport.resources as CommittedResource[],
    {
      entries: data.transport.resources
        .filter((r) => (r as CommittedResource).kind !== "vfs-staged")
        .map(() => ({ kind: "vfs" as const })),
    },
    () => {
      throw new Error("no pipes");
    },
    data.transport.bindings,
  );
  installWorkerBindings({ ...data.transport, resources: joined }, wasi.descriptors, vfsCodec);
  const instance = new WebAssembly.Instance(minimalWasm);
  wasi.launch(instance);
  activeWasi = wasi;
  activeClient = guestClient;
  self.postMessage({ type: "bootstrapped", rooted: wasiRooted(wasi.state) });
};
