import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import { VfsGuestClient } from "../../vfs/transport/guest-client.js";
import { VfsWasiFileSystem } from "../../vfs/wasi/adapter.js";
import { atomicHost } from "./wasi-atomic-host";

interface GuestRequest {
  readonly connection: VfsConnection;
  readonly scenario?: "append" | "create" | "enospc" | "parkwrite";
  readonly racer?: VfsConnection;
  readonly exclusive?: boolean;
  readonly byte?: number;
  readonly sizes?: readonly number[];
  readonly gate?: SharedArrayBuffer;
}

const encoder = new TextEncoder();
let run: (() => void) | undefined;

/** Race a second process's create between this guest's path resolve and its create. */
function raceCreate(fs: VfsRuntimeClient, racer: VfsRuntimeClient, exclusive: boolean): void {
  const host = atomicHost(fs);
  const rival = atomicHost(racer);
  const resolve = fs.resolve.bind(fs);
  let competing = -1;
  fs.resolve = (directory, path, followFinal, rooted) => {
    const snapshot = resolve(directory, path, followFinal, rooted);
    if (path === "raced" && typeof snapshot !== "number" && snapshot.node === undefined) {
      fs.resolve = resolve;
      const opened = rival.open("raced", 1);
      if (opened.error !== 0) throw new Error(`competing create failed: ${opened.error}`);
      competing = opened.fd;
      racer.writeFile("/raced", encoder.encode("winner"));
    }
    return snapshot;
  };
  try {
    const opened = host.open("raced", exclusive ? 5 : 1);
    const sameInode =
      opened.error === 0 && competing >= 0
        ? inodeOf(host, fs, opened.fd) === inodeOf(rival, racer, competing)
        : undefined;
    self.postMessage({ ...opened, sameInode, errors: host.errors.concat(rival.errors) });
  } finally {
    host.wasi.descriptors.dispose();
    rival.wasi.descriptors.dispose();
  }
}

function inodeOf(host: ReturnType<typeof atomicHost>, fs: VfsRuntimeClient, fd: number): number {
  const resource = host.wasi.descriptors.get(fd)!.resource as { readonly handle: number };
  return fs.stat(resource.handle).ino;
}

/**
 * Park this guest inside a multi-frame write: once the kernel has accepted two frames and asked
 * for the third, the guest stops before handing it over until `gate` is released (or the Worker
 * is killed). The hook sits on the guest's frame handoff, which every continuation frame passes
 * through. Counting `Atomics.wait` calls would not work: the guest skips a wait whenever the
 * kernel has already answered, so under load the write could finish without parking.
 */
function parkInsideWrite(connection: VfsConnection, size: number, gate: Int32Array): void {
  // Frame 1 travels with the request; the first continuation is frame 2.
  const beforeWriteFrame = (frameSeq: number) => {
    if (frameSeq !== 3) return;
    self.postMessage({ writing: true });
    Atomics.wait(gate, 0, 0);
  };
  const fs = new VfsWasiFileSystem(
    new VfsGuestClient({
      laneId: connection.laneId,
      sab: connection.sab,
      doorbellPort: connection.port,
      ownerEpoch: connection.ownerEpoch,
      caller: connection.caller,
      attachGeneration: connection.attachGeneration,
      slotTable: connection.slotTable,
      beforeWriteFrame,
    }),
    connection.machineId !== undefined ? { machineId: connection.machineId } : {},
  );
  const host = atomicHost(fs);
  const opened = host.open("shared");
  if (opened.error) throw new Error(`open failed: ${opened.error}`);
  host.iovecs([new Uint8Array(size).fill(90)]);
  try {
    const error = host.calls.fd_write!(opened.fd, 0, 1, 1024);
    self.postMessage({ error, written: host.view().getUint32(1024, true), errors: host.errors });
  } finally {
    host.wasi.descriptors.dispose();
    fs.close();
  }
}

function appendOnRequest(fs: VfsRuntimeClient, byte: number, sizes: readonly number[]): void {
  const host = atomicHost(fs);
  const opened = host.open("shared", 0, 1);
  if (opened.error) throw new Error(`open failed: ${opened.error}`);
  const chunks = sizes.map((size) => new Uint8Array(size).fill(byte));
  host.iovecs(chunks);
  run = () => {
    try {
      self.postMessage({ writing: true });
      const error = host.calls.fd_write!(opened.fd, 0, chunks.length, 1024);
      self.postMessage({
        error,
        written: host.view().getUint32(1024, true),
        offset: host.tell(opened.fd),
        errors: host.errors,
      });
    } finally {
      host.wasi.descriptors.dispose();
      fs.dispose();
    }
  };
  self.postMessage({ ready: true });
}

function writeUntilFull(fs: VfsRuntimeClient, size: number): void {
  const host = atomicHost(fs);
  try {
    const opened = host.open("shared");
    if (opened.error) throw new Error(`open failed: ${opened.error}`);
    host.iovecs([new Uint8Array(size).fill(90)]);
    const error = host.calls.fd_write!(opened.fd, 0, 1, 1024);
    self.postMessage({ error, errors: host.errors });
  } finally {
    host.wasi.descriptors.dispose();
  }
}

self.onmessage = (event: MessageEvent<GuestRequest | "write">) => {
  if (event.data === "write") {
    run!();
    return;
  }
  const request = event.data;
  const sizes = request.sizes ?? [];
  if (request.scenario === "parkwrite") {
    parkInsideWrite(request.connection, sizes[0]!, new Int32Array(request.gate!));
    return;
  }
  const fs = new VfsRuntimeClient(request.connection);
  switch (request.scenario) {
    case "create": {
      const racer = new VfsRuntimeClient(request.racer!);
      try {
        raceCreate(fs, racer, request.exclusive ?? false);
      } finally {
        racer.dispose();
        fs.dispose();
      }
      return;
    }
    case "enospc":
      writeUntilFull(fs, sizes[0]!);
      fs.dispose();
      return;
    default:
      appendOnRequest(fs, request.byte ?? 0, sizes);
  }
};
