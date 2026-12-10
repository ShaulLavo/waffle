import { expect, test } from "bun:test";
import { ENOTSUP } from "../core/control/errno.js";
import { ProcessError } from "../core/control/errors.js";
import { descriptorKernelFd } from "../core/descriptors.js";
import { RIGHTS_ALL } from "../core/rights.js";
import {
  createFilesystemDescriptorCodec,
  type FilesystemKernelFdToken,
} from "../proc/filesystem-codec.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  installWorkerBindings,
  type WorkerProcessMessage,
} from "../proc/worker-client.js";
import { commandExecTransfer, commandTransferBytes } from "../proc/command-transfer.js";
import { joinSpawnResources, type CommittedResource } from "../proc/owner/attachment.js";
import type { OwnerWireBinding } from "../proc/owner/request-codec.js";
import { createSiblingVfsIdentity } from "../vfs/runtime-bridge.js";
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js";
import { guestModule } from "./fixtures/publication-wasm.js";
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  stageTestVfsSuccessor,
} from "./vfs-test-fs.js";

// Lane A and lane B are two lanes of one process, as two threads are. A opens a file that B never
// touches; B's exec and spawn must still carry it, at its number, since the process holds it.

const PID = 1;
const SIBLING_FD = 40;
const TEXT = "sibling";
const IOVEC = 64;
const BUFFER = 128;
const NREAD = 96;
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

const laneModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_close", parameters: ["i32"] },
]);

function readText(lane: KernelLane, fd: number): string {
  const view = new DataView(lane.memory.buffer);
  view.setUint32(IOVEC, BUFFER, true);
  view.setUint32(IOVEC + 4, TEXT.length, true);
  expect(lane.call("fd_read", fd, IOVEC, 1, NREAD)).toBe(0);
  const count = new DataView(lane.memory.buffer).getUint32(NREAD, true);
  return fromUtf8.decode(new Uint8Array(lane.memory.buffer, BUFFER, count));
}

/**
 * Open `/file` in A at `SIBLING_FD`. A's stdio are host streams this realm serves, which B adopts as
 * unmappable endpoints that only the endpoint relay can export; `closeStdio` leaves A only its root
 * preopen besides the file.
 */
function openInA(a: KernelLane, closeStdio: boolean): void {
  if (closeStdio) for (const fd of [0, 1, 2]) expect(a.call("fd_close", fd)).toBe(0);
  a.fs.writeFile("/file", utf8.encode(TEXT));
  const root = a.fs.preopen("/");
  const resolved = a.fs.resolve(root, "file", true);
  if (typeof resolved === "number" || resolved.node === undefined)
    throw new Error(`resolve failed: ${String(resolved)}`);
  const handle = resolved.node;
  a.fs.retain(handle, { access: "readwrite" });
  const opened = a.wasi.descriptors.open(
    { kind: "file", handle, append: false },
    RIGHTS_ALL,
    0n,
    () => a.fs.release(handle),
  );
  expect(a.wasi.descriptors.dupTo(opened, SIBLING_FD, false)).toBe(SIBLING_FD);
  expect(a.wasi.descriptors.close(opened)).toBe(true);
}

/**
 * Stage a successor that holds clones of `resources`' kernel slots, as the owner does for a spawn
 * or an exec, and install `bindings` into a fresh image over it.
 */
async function landImage(
  b: KernelLane,
  bindings: readonly OwnerWireBinding[],
  resources: readonly unknown[],
  run: (image: KernelLane) => void,
): Promise<void> {
  const tokens = resources as readonly FilesystemKernelFdToken[];
  const { staged, connection } = await stageTestVfsSuccessor(
    b.fs.connection,
    tokens.map((token) => token.kernelFd),
  );
  staged.publish();
  const image = createKernelLane(connection, laneModule, { sibling: true });
  try {
    installWorkerBindings(
      {
        ...createWorkerProcessTransport({ pid: PID + 1, job: 1, cwd: "/" }),
        bindings: Array.from(bindings),
        resources: tokens.map((token, index) =>
          structuredClone({ ...token, kernelFd: staged.kernelFds[index]! }),
        ),
      },
      image.wasi.descriptors,
      createFilesystemDescriptorCodec(image.fs),
    );
    run(image);
  } finally {
    image.dispose();
  }
}

function expectSiblingFile(image: KernelLane): void {
  const entry = image.wasi.descriptors.get(SIBLING_FD);
  expect(entry?.resource.kind).toBe("file");
  expect(descriptorKernelFd(entry!)).toBe(SIBLING_FD);
  expect(readText(image, SIBLING_FD)).toBe(TEXT);
}

async function withSiblingLanes(
  run: (a: KernelLane, b: KernelLane) => Promise<void>,
  closeStdio = true,
) {
  const identity = createTestVfsIdentity();
  const a = createKernelLane(connectTestVfsIdentity(identity), laneModule);
  let b: KernelLane | undefined;
  try {
    b = createKernelLane(connectTestVfsIdentity(createSiblingVfsIdentity(identity)), laneModule, {
      sibling: true,
    });
    openInA(a, closeStdio);
    expect(b.wasi.descriptors.peek(SIBLING_FD)).toBeUndefined();
    await run(a, b);
  } finally {
    try {
      b?.dispose();
    } finally {
      a.dispose();
    }
  }
}

function processClient(
  b: KernelLane,
  posted: WorkerProcessMessage[],
  transport = createWorkerProcessTransport({ pid: PID, job: 1, cwd: "/" }),
): WorkerProcessClient {
  return new WorkerProcessClient({
    transport,
    descriptors: b.wasi.descriptors,
    codec: createFilesystemDescriptorCodec(b.fs),
    postMessage: (message) => posted.push(message),
    registerRevocation: () => () => {},
    prepareExec: () => ({ data: {} }),
  });
}

function request() {
  return {
    executable: "/bin/next",
    argv: ["next"],
    env: {},
    cwd: "/",
    fds: [],
    exactDescriptors: true,
  };
}

test("an exact spawn from lane B carries a descriptor only lane A opened, at its number", async () => {
  await withSiblingLanes(async (_a, b) => {
    const plan = processClient(b, []).ownerRequest(PID, { ...request(), job: -1 });
    expect(plan.request.bindings.map((binding) => binding.fd)).toContain(SIBLING_FD);
    const tokens = joinSpawnResources(
      plan.request.resources as readonly CommittedResource[],
      plan.attachment,
      () => {
        throw new Error("a file spawn binds no pipe");
      },
    );
    await landImage(b, plan.request.bindings, tokens, expectSiblingFile);
  });
});

test("an exact exec from lane B keeps a descriptor only lane A opened, at its number", async () => {
  await withSiblingLanes(async (_a, b) => {
    const posted: WorkerProcessMessage[] = [];
    processClient(b, posted).exec(PID, request());
    const message = posted[0] as Extract<WorkerProcessMessage, { operation: "exec" }>;
    expect(message.transport.bindings.map((binding) => binding.fd)).toContain(SIBLING_FD);
    await landImage(b, message.transport.bindings, message.transport.resources, expectSiblingFile);
  });
});

test("lane B's inheritable descriptors include one only lane A opened", async () => {
  await withSiblingLanes(async (_a, b) => {
    expect(b.wasi.descriptors.inheritable()).toEqual([SIBLING_FD]);
  });
});

function expectNotSupported(run: () => unknown): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ProcessError);
  expect((caught as ProcessError).errno).toBe(ENOTSUP);
}

test("an exact spawn from lane B refuses lane A's stdio before anything is staged", async () => {
  await withSiblingLanes(async (_a, b) => {
    const posted: WorkerProcessMessage[] = [];
    expectNotSupported(() => processClient(b, posted).ownerRequest(PID, { ...request(), job: -1 }));
    expect(posted).toEqual([]);
    expect(readText(b, SIBLING_FD)).toBe(TEXT);
  }, false);
});

test("an exact exec from lane B refuses lane A's stdio and leaves the image running", async () => {
  await withSiblingLanes(async (_a, b) => {
    const plain = createWorkerProcessTransport({ pid: PID, job: 1, cwd: "/" });
    const transport = {
      ...plain,
      commandTransfer: new SharedArrayBuffer(commandTransferBytes(plain.directory)),
    };
    const handoff = commandExecTransfer(transport)!;
    const before = Atomics.load(handoff.cells, 0);
    const posted: WorkerProcessMessage[] = [];
    expectNotSupported(() => processClient(b, posted, transport).exec(PID, request()));
    expect(posted).toEqual([]);
    expect(Atomics.load(handoff.cells, 0)).toBe(before);
    expect(b.wasi.descriptors.get(0)).toBeDefined();
    expect(readText(b, SIBLING_FD)).toBe(TEXT);
  }, false);
});
