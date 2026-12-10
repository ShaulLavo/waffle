import { descriptorKernelFd, type Stream } from "../../core/descriptors.js";
import { installRelayedPipes } from "../../core/relayed-pipe.js";
import type { VfsConnection } from "../../vfs/runtime-bridge.js";
import { createKernelLane, type KernelLane } from "./kernel-lane.js";
import { relayLanePreview1, RelayLaneOp, type RelayLaneRequest } from "./relay-lane-ops.js";

interface Start {
  readonly type: "start";
  readonly connection: VfsConnection;
  readonly wake: SharedArrayBuffer;
}

const IOVEC = 64;
const NBYTES = 96;
const DATA = 512;
const utf8 = new TextEncoder();
const text = new TextDecoder();

let lane: KernelLane | undefined;

function setIovec(target: KernelLane, length: number): DataView {
  const view = new DataView(target.memory.buffer);
  view.setUint32(IOVEC, DATA, true);
  view.setUint32(IOVEC + 4, length, true);
  return view;
}

function read(target: KernelLane, fd: number, count: number) {
  const view = setIovec(target, count);
  const errno = target.call("fd_read", fd, IOVEC, 1, NBYTES);
  const length = errno === 0 ? view.getUint32(NBYTES, true) : 0;
  return {
    errno,
    text: text.decode(new Uint8Array(target.memory.buffer, DATA, length)),
  };
}

function write(target: KernelLane, fd: number, value: string) {
  const bytes = utf8.encode(value);
  new Uint8Array(target.memory.buffer, DATA, bytes.byteLength).set(bytes);
  const view = setIovec(target, bytes.byteLength);
  const errno = target.call("fd_write", fd, IOVEC, 1, NBYTES);
  return { errno, written: errno === 0 ? view.getUint32(NBYTES, true) : 0 };
}

function run(target: KernelLane, request: RelayLaneRequest): unknown {
  switch (request.op) {
    case RelayLaneOp.READ:
      return read(target, request.fd, request.count ?? 0);
    case RelayLaneOp.WRITE:
      return write(target, request.fd, request.text ?? "");
    case RelayLaneOp.CLOSE:
      return { errno: target.call("fd_close", request.fd) };
    case RelayLaneOp.DUP: {
      const fd = target.wasi.descriptors.dup(request.fd);
      return {
        fd,
        kernelFd: descriptorKernelFd(target.wasi.descriptors.peek(fd)!),
      };
    }
    case RelayLaneOp.READINESS:
      return (target.wasi.descriptors.get(request.fd)!.resource as Stream).readiness();
  }
}

// Lane B of a process on its own thread: a sibling lane that adopts the descriptors lane A, on
// the test's thread, creates, and runs each operation the test posts.
self.onmessage = ({ data }: MessageEvent<Start | RelayLaneRequest>) => {
  try {
    if (data.type === "start") {
      lane = createKernelLane({ client: data.connection, dispose() {} }, relayLanePreview1(), {
        sibling: true,
      });
      installRelayedPipes(lane.wasi.descriptors, new Int32Array(data.wake));
      postMessage({ result: true });
      return;
    }
    if (!lane) throw new Error("relay lane is not started");
    postMessage({ result: run(lane, data) });
  } catch (error) {
    postMessage({ error: String(error) });
  }
};
