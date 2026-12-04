import assert from "node:assert/strict";
import { DescriptorTable, type Descriptor } from "../../core/descriptors.ts";
import {
  createFilesystemDescriptorCodec,
  isFilesystemKernelFdToken,
} from "../../proc/filesystem-codec.ts";
import { VfsRuntimeClient } from "../../vfs/runtime-bridge.ts";
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  stageTestVfsSuccessor,
} from "../vfs-test-fs.ts";

export const Int32Array = globalThis.Int32Array;

/** @compileFixture Parsed by the authority guard, never called. */
export function unlistedGetter(view: Int32Array): ArrayBufferLike {
  return view.buffer;
}

function repeatedExports(
  codec: ReturnType<typeof createFilesystemDescriptorCodec>,
  descriptor: Descriptor,
  expected: SharedArrayBuffer,
): void {
  const prototype = Object.getPrototypeOf(Int32Array.prototype);
  const original = Object.getOwnPropertyDescriptor(prototype, "buffer");
  assert.ok(original);
  const replacement = new SharedArrayBuffer(16);
  let calls = 0;
  Object.defineProperty(prototype, "buffer", {
    configurable: true,
    get() {
      calls++;
      return replacement;
    },
  });
  try {
    assert.equal(new Int32Array(4).buffer, replacement, "replacement getter control");
    assert.equal(calls, 1, "ordinary lookup invokes replacement getter");
    calls = 0;
    for (let index = 0; index < 2; index++) {
      const token = codec.export(descriptor, index);
      assert.ok(isFilesystemKernelFdToken(token));
      assert.equal(token.offset, expected, "repeated export preserves offset buffer identity");
      assert.equal(calls, 0, "repeated export avoids mutable buffer getter");
    }
  } finally {
    Object.defineProperty(prototype, "buffer", original);
  }
}

async function repeatedFilesystemExports(imported: boolean): Promise<void> {
  const rootIdentity = createTestVfsIdentity();
  const parentLane = connectTestVfsIdentity(rootIdentity);
  const client = new VfsRuntimeClient(parentLane.client);
  const parent = new DescriptorTable();
  const childTable = new DescriptorTable();
  let childLane: { dispose(): void } | undefined;
  let child: VfsRuntimeClient | undefined;
  try {
    client.writeFile("/file", new TextEncoder().encode("abcdef"));
    const root = client.preopen("/");
    const resolved = client.resolve(root, "file", true);
    assert.ok(typeof resolved !== "number" && resolved.node !== undefined);
    const handle = resolved.node;
    client.retain(handle);
    const fd = parent.open({ kind: "file", handle, offset: 3, append: true }, 7n, 0n, () =>
      client.release(handle),
    );
    const exporter = createFilesystemDescriptorCodec(client);
    const descriptor = parent.get(fd);
    assert.ok(descriptor);
    const token = exporter.export(descriptor, fd);
    assert.ok(isFilesystemKernelFdToken(token));
    assert.ok(token.offset);
    if (!imported) return repeatedExports(exporter, descriptor, token.offset);
    // The child's table holds a clone of the parent's kernel fd, as SPAWN_FDS leaves it.
    const { staged, connection } = await stageTestVfsSuccessor(client.connection, [token.kernelFd]);
    childLane = connection;
    staged.publish();
    const received = structuredClone({ ...token, kernelFd: staged.kernelFds[0]! });
    assert.ok(received.offset);
    child = new VfsRuntimeClient(connection.client);
    const description = createFilesystemDescriptorCodec(child).import(received, fd);
    const childFd = childTable.add(description, { rightsBase: 7n, rightsInheriting: 0n });
    const childDescriptor = childTable.get(childFd);
    assert.ok(childDescriptor);
    assert.equal(description.resource.kind, "file");
    repeatedExports(createFilesystemDescriptorCodec(child), childDescriptor, received.offset);
    assert.equal(descriptor.resource.kind === "file" && descriptor.resource.offset, 3);
    assert.equal(descriptor.resource.kind === "file" && descriptor.resource.append, true);
  } finally {
    childTable.dispose();
    parent.dispose();
    child?.dispose();
    childLane?.dispose();
    client.dispose();
    parentLane.dispose();
  }
}

if (import.meta.main) await repeatedFilesystemExports(process.argv[2] === "imported");
